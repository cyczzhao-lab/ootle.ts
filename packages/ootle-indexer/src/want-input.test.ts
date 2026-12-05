//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit tests for `resolveWantInputs`. Each case stubs the `IndexerClient` shape
// `want-input.ts` actually consumes (`substatesGet` for `SpecificSubstate`,
// `getTransport().sendGet` for `VaultForResource`), no real network.

import type { IndexerClient } from "@tari-project/indexer-client";
import { describe, expect, it, vi } from "vitest";
import { IndexerClientError, InvalidArgumentError, WalletError } from "@tari-project/ootle";
import { resolveWantInputs } from "./want-input";
import { TEST_RESOURCE_ADDRESS } from "./test/fixtures";

function cborArrayHead(len: number): string {
  return len < 24 ? (0x80 | len).toString(16).padStart(2, "0") : "98" + len.toString(16).padStart(2, "0");
}

function encodeComponentCborBase64(vaultHexIds: string[]): string {
  const header = "85" + "5820" + "00".repeat(32) + "820080" + "82a0820180" + "4100" + "820080";
  const vaults = vaultHexIds.map((vh) => "d8845820" + vh).join("");
  const body = "81" + cborArrayHead(vaultHexIds.length) + vaults;
  return Buffer.from("82008182" + header + body, "hex").toString("base64");
}

function encodeVaultCborBase64(
  resourceHex: string,
  kind: "Fungible" | "NonFungible" | "Confidential" | "Stealth" = "Fungible",
): string {
  const resource = "d8835820" + resourceHex;
  let container: string;
  switch (kind) {
    case "Fungible":
      container = "820083" + resource + "0500";
      break;
    case "NonFungible":
      container = "820183" + resource + "8080";
      break;
    case "Confidential":
      container = "820285" + resource + "80008000";
      break;
    case "Stealth":
      container = "820383" + resource + "0500";
      break;
  }
  return Buffer.from("82028182" + container + "00", "hex").toString("base64");
}

function makeClient(opts: {
  substatesGet?: ReturnType<typeof vi.fn>;
  sendGet?: ReturnType<typeof vi.fn>;
}): IndexerClient {
  return {
    substatesGet: opts.substatesGet ?? vi.fn(),
    getTransport: () => ({ sendGet: opts.sendGet ?? vi.fn() }),
  } as unknown as IndexerClient;
}

describe("resolveWantInputs — VaultForResource", () => {
  it("returns the SubstateRequirement of the matched vault component", async () => {
    // `template_address` is typed as `Hash32 | null` on the binding; the test feeds a
    // fixture string matching whatever the resolver compares against, which is what
    // the production code reads at runtime.
    const match = {
      substate_id: "vault_aaaa",
      template_address: TEST_RESOURCE_ADDRESS,
      version: 9,
      module_name: null,
      timestamp: "0",
    };
    const sendGet = vi.fn().mockResolvedValue({ substates: [match] });
    const client = makeClient({ sendGet });

    const result = await resolveWantInputs(client, [
      { type: "VaultForResource", resourceAddress: TEST_RESOURCE_ADDRESS },
    ]);

    expect(result).toEqual([{ substate_id: "vault_aaaa", version: 9 }]);
    expect(sendGet).toHaveBeenCalledWith("substates", {
      filter_by_template: TEST_RESOURCE_ADDRESS,
      filter_by_type: "Vault",
      limit: 1,
    });
  });

  it("throws WalletError when no vault matches the resource address", async () => {
    const sendGet = vi.fn().mockResolvedValue({ substates: [] });
    const client = makeClient({ sendGet });

    await expect(
      resolveWantInputs(client, [{ type: "VaultForResource", resourceAddress: TEST_RESOURCE_ADDRESS }]),
    ).rejects.toThrow(WalletError);
    await expect(
      resolveWantInputs(client, [{ type: "VaultForResource", resourceAddress: TEST_RESOURCE_ADDRESS }]),
    ).rejects.toThrow(`Could not find a vault for resource address: ${TEST_RESOURCE_ADDRESS}`);
  });
});

describe("resolveWantInputs — SpecificSubstate", () => {
  it("returns an already-versioned input without calling substatesGet", async () => {
    const substatesGet = vi.fn();
    const client = makeClient({ substatesGet });

    const result = await resolveWantInputs(client, [
      { type: "SpecificSubstate", substateId: "component_xxx", version: 3 },
    ]);

    expect(result).toEqual([{ substate_id: "component_xxx", version: 3 }]);
    expect(substatesGet).not.toHaveBeenCalled();
  });

  it("calls substatesGet to fill in the version when none is provided", async () => {
    const substatesGet = vi
      .fn()
      .mockResolvedValue({ version: 4, state: { up: { substate: { Utxo: { output: null, is_frozen: false } } } } });
    const client = makeClient({ substatesGet });

    const result = await resolveWantInputs(client, [{ type: "SpecificSubstate", substateId: "component_yyy" }]);

    expect(result).toEqual([{ substate_id: "component_yyy", version: 4 }]);
    expect(substatesGet).toHaveBeenCalledWith("component_yyy", {
      version: null,
      local_search_only: false,
      include_proof: false,
    });
  });

  it("wraps not-found and transport errors in IndexerClientError with cause", async () => {
    const notFoundErr = new Error("Substate not found");
    const client404 = makeClient({ substatesGet: vi.fn().mockRejectedValue(notFoundErr) });
    await expect(
      resolveWantInputs(client404, [{ type: "SpecificSubstate", substateId: "component_missing" }]),
    ).rejects.toMatchObject({
      name: "IndexerClientError",
      message: expect.stringContaining('Failed to find input "component_missing"'),
      cause: notFoundErr,
    });

    const netErr = new Error("connection refused");
    const clientNet = makeClient({ substatesGet: vi.fn().mockRejectedValue(netErr) });
    await expect(
      resolveWantInputs(clientNet, [{ type: "SpecificSubstate", substateId: "component_down" }]),
    ).rejects.toBeInstanceOf(IndexerClientError);
  });

  it("rejects a down substate returned by substatesGet instead of pinning a spent version", async () => {
    const substatesGet = vi.fn().mockResolvedValue({ version: 4, state: { down: {} } });
    const client = makeClient({ substatesGet });

    await expect(
      resolveWantInputs(client, [{ type: "SpecificSubstate", substateId: "component_" + "11".repeat(32) }]),
    ).rejects.toBeInstanceOf(IndexerClientError);

    // Optional SpecificSubstate (`required: false`) skips missing/down substates cleanly.
    const optionalResult = await resolveWantInputs(client, [
      { type: "SpecificSubstate", substateId: "component_" + "11".repeat(32), required: false },
    ]);
    expect(optionalResult).toEqual([]);
  });

  it("validates substateId and explicit version bounds and merges duplicate resolved inputs", async () => {
    const client = makeClient({});
    await expect(resolveWantInputs(client, [{ type: "SpecificSubstate", substateId: "" }])).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(
      resolveWantInputs(client, [{ type: "SpecificSubstate", substateId: "component_x", version: -1 }]),
    ).rejects.toThrow(InvalidArgumentError);
    await expect(
      resolveWantInputs(client, [{ type: "SpecificSubstate", substateId: "component_x", version: 1.5 }]),
    ).rejects.toThrow(InvalidArgumentError);
    await expect(
      resolveWantInputs(client, [
        { type: "SpecificSubstate", substateId: "component_x", version: Number.MAX_SAFE_INTEGER + 1 },
      ]),
    ).rejects.toThrow(InvalidArgumentError);

    const deduped = await resolveWantInputs(client, [
      { type: "SpecificSubstate", substateId: "component_x", version: 3 },
      { type: "SpecificSubstate", substateId: "component_x", version: 3 },
    ]);
    expect(deduped).toEqual([{ substate_id: "component_x", version: 3 }]);

    await expect(
      resolveWantInputs(client, [
        { type: "SpecificSubstate", substateId: "component_x", version: 2 },
        { type: "SpecificSubstate", substateId: "component_x", version: 3 },
      ]),
    ).rejects.toThrow(InvalidArgumentError);
  });
});

describe("resolveWantInputs — component-scoped VaultForResource & AllComponentVaults", () => {
  const COMPONENT_ID = "component_" + "ab".repeat(32);
  const VAULT_A_HEX = "11".repeat(32);
  const VAULT_B_HEX = "22".repeat(32);
  const RES_A_HEX = "aa".repeat(32);
  const RES_B_HEX = "bb".repeat(32);

  it("walks the component state via substatesGet to locate matching vaults across container kinds", async () => {
    const substatesGet = vi.fn(async (id: string) => {
      if (id === COMPONENT_ID) {
        return { version: 2, state: { up: { substate: encodeComponentCborBase64([VAULT_A_HEX, VAULT_B_HEX]) } } };
      }
      if (id === `vault_${VAULT_A_HEX}`) {
        return { version: 5, state: { up: { substate: encodeVaultCborBase64(RES_A_HEX, "Fungible") } } };
      }
      if (id === `vault_${VAULT_B_HEX}`) {
        return { version: 8, state: { up: { substate: encodeVaultCborBase64(RES_B_HEX, "Stealth") } } };
      }
      throw Object.assign(new Error("not found"), { status: 404 });
    });
    const sendGet = vi.fn();
    const client = makeClient({ substatesGet, sendGet });

    const matched = await resolveWantInputs(client, [
      {
        type: "VaultForResource",
        componentAddress: COMPONENT_ID,
        resourceAddress: `resource_${RES_B_HEX}`,
      },
    ]);
    expect(matched).toEqual([{ substate_id: `vault_${VAULT_B_HEX}`, version: 8 }]);
    expect(sendGet).not.toHaveBeenCalled();

    const allVaults = await resolveWantInputs(client, [{ type: "AllComponentVaults", componentAddress: COMPONENT_ID }]);
    expect(allVaults).toEqual([
      { substate_id: `vault_${VAULT_A_HEX}`, version: 5 },
      { substate_id: `vault_${VAULT_B_HEX}`, version: 8 },
    ]);
  });

  it("wraps transport errors on VaultForResource in IndexerClientError and handles required=false", async () => {
    const transportErr = new Error("socket hang up");
    const legacyClient = makeClient({ sendGet: vi.fn().mockRejectedValue(transportErr) });
    await expect(
      resolveWantInputs(legacyClient, [{ type: "VaultForResource", resourceAddress: TEST_RESOURCE_ADDRESS }]),
    ).rejects.toMatchObject({
      name: "IndexerClientError",
      cause: transportErr,
    });

    const missingCompClient = makeClient({
      substatesGet: vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { status: 404 })),
    });
    const skipped = await resolveWantInputs(missingCompClient, [
      {
        type: "VaultForResource",
        componentAddress: COMPONENT_ID,
        resourceAddress: TEST_RESOURCE_ADDRESS,
        required: false,
      },
    ]);
    expect(skipped).toEqual([]);
  });
});
