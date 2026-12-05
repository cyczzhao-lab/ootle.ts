//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { ListSubstateItem, ResourceContainer, SubstateRequirement } from "@tari-project/ootle-ts-bindings";
import {
  IndexerClientError,
  InvalidArgumentError,
  WalletError,
  iterVaultIdsInState,
  upSubstateValue,
} from "@tari-project/ootle";
import type { IndexerClient } from "@tari-project/indexer-client";
import { isNotFoundError } from "./not-found";

/**
 * Lazily describes an input the transaction needs, resolved by querying the indexer.
 * Mirrors `WantInput` from the Rust ootle-rs crate.
 *
 * - `VaultForResource` — find the vault(s) holding `resourceAddress` inside `componentAddress`
 *   (or via the legacy transport list query when `componentAddress` is omitted).
 * - `AllComponentVaults` — discover every vault referenced by `componentAddress`.
 * - `SpecificSubstate` — resolve a specific substate by ID (same as `resolveInputs` but
 *   deferred until `resolveWantInputs` is called).
 */
export type WantInput =
  | {
      type: "VaultForResource";
      componentAddress?: string;
      resourceAddress: string;
      required?: boolean;
    }
  | {
      type: "SpecificSubstate";
      substateId: string;
      version?: number | null;
      required?: boolean;
    }
  | {
      type: "AllComponentVaults";
      componentAddress: string;
    };

/**
 * Resolves a list of `WantInput` descriptors by querying the indexer, returning
 * deduplicated, versioned `SubstateRequirement` objects ready to attach to a transaction.
 *
 * Mirrors `TransactionInputResolver` from the Rust ootle-rs crate.
 *
 * @throws {InvalidArgumentError} when an identifier or explicit version is malformed, or two
 *   entries specify conflicting versions for the same substate.
 * @throws {WalletError} when a required `VaultForResource` query finds no matching vault for
 *   the given resource address (an account-shape problem on the caller's side), or a component
 *   address resolves to a non-`Component` substate.
 * @throws {IndexerClientError} when an indexer lookup fails or resolves to a spent (`down`)
 *   substate.
 */
export async function resolveWantInputs(client: IndexerClient, wants: WantInput[]): Promise<SubstateRequirement[]> {
  const batches = await Promise.all(wants.map((want) => resolveSingleWant(client, want)));
  return mergeResolvedRequirements(batches.flat());
}

async function resolveSingleWant(client: IndexerClient, want: WantInput): Promise<SubstateRequirement[]> {
  if (want.type === "SpecificSubstate") {
    assertNonEmptyString(want.substateId, "SpecificSubstate.substateId");
    const required = want.required ?? true;
    if (want.version != null) {
      assertValidVersion(want.version, "SpecificSubstate.version");
      return [{ substate_id: want.substateId, version: want.version }];
    }
    try {
      const substate = await client.substatesGet(want.substateId, {
        version: null,
        local_search_only: false,
        include_proof: false,
      });
      if ("down" in substate.state) {
        if (!required) return [];
        throw new IndexerClientError(
          `Failed to find input "${want.substateId}": substate version ${substate.version} has been spent.`,
        );
      }
      return [{ substate_id: want.substateId, version: substate.version }];
    } catch (error) {
      if (error instanceof IndexerClientError) throw error;
      if (isNotFoundError(error)) {
        if (!required) return [];
        const message = error instanceof Error ? error.message : String(error);
        throw new IndexerClientError(
          `Failed to find input "${want.substateId}": ${message}. ` +
            `Verify the substate id is correct (typo? wrong network?) or wait for the producing transaction to finalize.`,
          { cause: error },
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new IndexerClientError(
        `Failed to resolve input "${want.substateId}": ${message}. ` +
          `Check the indexer URL points at the same network as the substate.`,
        { cause: error },
      );
    }
  }

  if (want.type === "AllComponentVaults") {
    assertNonEmptyString(want.componentAddress, "AllComponentVaults.componentAddress");
    const vaults = await fetchComponentVaults(client, want.componentAddress, true);
    return vaults.map(({ vaultId, version }) => ({ substate_id: vaultId, version }));
  }

  assertNonEmptyString(want.resourceAddress, "VaultForResource.resourceAddress");
  const required = want.required ?? true;

  if (want.componentAddress !== undefined) {
    assertNonEmptyString(want.componentAddress, "VaultForResource.componentAddress");
    const vaults = await fetchComponentVaults(client, want.componentAddress, required);
    if (vaults === null) return [];
    const matched = vaults.filter((v) => v.resourceAddress === want.resourceAddress);
    if (matched.length === 0) {
      if (!required) return [];
      throw new WalletError(`Could not find a vault for resource address: ${want.resourceAddress}`);
    }
    return matched.map(({ vaultId, version }) => ({ substate_id: vaultId, version }));
  }

  // Legacy fallback when no componentAddress is supplied.
  let result: { substates: ListSubstateItem[] };
  try {
    const query: Record<string, unknown> = {
      filter_by_template: want.resourceAddress,
      filter_by_type: "Vault",
      limit: 1,
    };
    result = await client.getTransport().sendGet<{ substates: ListSubstateItem[] }>("substates", query);
  } catch (error) {
    if (isNotFoundError(error) && !required) return [];
    const message = error instanceof Error ? error.message : String(error);
    throw new IndexerClientError(`Failed to resolve vault for resource "${want.resourceAddress}": ${message}`, {
      cause: error,
    });
  }

  const match = result.substates.find(
    (s) => s.template_address === want.resourceAddress || s.substate_id === want.resourceAddress,
  );

  if (!match) {
    if (!required) return [];
    throw new WalletError(`Could not find a vault for resource address: ${want.resourceAddress}`);
  }

  return [{ substate_id: match.substate_id, version: match.version }];
}

interface ResolvedVault {
  vaultId: string;
  version: number;
  resourceAddress: string;
}

async function fetchComponentVaults(
  client: IndexerClient,
  componentAddress: string,
  required: true,
): Promise<ResolvedVault[]>;
async function fetchComponentVaults(
  client: IndexerClient,
  componentAddress: string,
  required: boolean,
): Promise<ResolvedVault[] | null>;
async function fetchComponentVaults(
  client: IndexerClient,
  componentAddress: string,
  required: boolean,
): Promise<ResolvedVault[] | null> {
  let componentResp;
  try {
    componentResp = await client.substatesGet(componentAddress, {
      version: null,
      local_search_only: false,
      include_proof: false,
    });
  } catch (error) {
    if (isNotFoundError(error)) {
      if (!required) return null;
      const message = error instanceof Error ? error.message : String(error);
      throw new IndexerClientError(`Failed to find component "${componentAddress}": ${message}`, { cause: error });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new IndexerClientError(`Failed to resolve component "${componentAddress}": ${message}`, { cause: error });
  }

  const componentValue = upSubstateValue(componentResp);
  if (componentValue === null) {
    if (!required) return null;
    throw new IndexerClientError(
      `Failed to find component "${componentAddress}": substate version ${componentResp.version} has been spent.`,
    );
  }
  if (typeof componentValue !== "object" || !("Component" in componentValue)) {
    throw new WalletError(`Expected Component substate at "${componentAddress}"`);
  }

  const vaultIds = Array.from(iterVaultIdsInState(componentValue.Component.body.state));
  return Promise.all(
    vaultIds.map(async (vaultId): Promise<ResolvedVault> => {
      let vaultResp;
      try {
        vaultResp = await client.substatesGet(vaultId, {
          version: null,
          local_search_only: false,
          include_proof: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new IndexerClientError(
          `Vault "${vaultId}" referenced by component "${componentAddress}" could not be fetched: ${message}`,
          { cause: error },
        );
      }
      const vaultValue = upSubstateValue(vaultResp);
      if (vaultValue === null) {
        throw new IndexerClientError(
          `Vault "${vaultId}" referenced by component "${componentAddress}" is spent at version ${vaultResp.version}`,
        );
      }
      if (typeof vaultValue !== "object" || !("Vault" in vaultValue)) {
        throw new WalletError(`Expected Vault substate at "${vaultId}"`);
      }
      return {
        vaultId,
        version: vaultResp.version,
        resourceAddress: containerResourceAddress(vaultValue.Vault.resource_container),
      };
    }),
  );
}

function containerResourceAddress(container: ResourceContainer): string {
  if ("Fungible" in container) return container.Fungible.address;
  if ("NonFungible" in container) return container.NonFungible.address;
  if ("Confidential" in container) return container.Confidential.address;
  if ("Stealth" in container) return container.Stealth.address;
  throw new WalletError(`Unrecognised vault resource container: ${JSON.stringify(container)}`);
}

function assertNonEmptyString(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${field} must be a non-empty string`);
  }
}

function assertValidVersion(version: number, field: string): void {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new InvalidArgumentError(`${field} must be a non-negative safe integer, got ${version}`);
  }
}

function mergeResolvedRequirements(requirements: SubstateRequirement[]): SubstateRequirement[] {
  const byId = new Map<string, SubstateRequirement>();
  for (const req of requirements) {
    const existing = byId.get(req.substate_id);
    if (existing === undefined) {
      byId.set(req.substate_id, { substate_id: req.substate_id, version: req.version });
      continue;
    }
    if (existing.version !== null && req.version !== null && existing.version !== req.version) {
      throw new InvalidArgumentError(
        `Conflicting versions resolved for input "${req.substate_id}": ${existing.version} vs ${req.version}`,
      );
    }
    if (existing.version === null && req.version !== null) {
      existing.version = req.version;
    }
  }
  return Array.from(byId.values());
}
