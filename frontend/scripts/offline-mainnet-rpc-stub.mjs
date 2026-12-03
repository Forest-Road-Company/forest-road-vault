// Strictly offline JSON-RPC stub used only by verify-base-mainnet-build-offline.mjs.
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const ALLOWED_HOST = "sentinel-upstream.invalid";
const RUNTIMES_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "contracts",
  "deployments",
  "fixtures",
  "offline-multichain-runtimes.json",
);
const OFFLINE_RUNTIMES = fs.existsSync(RUNTIMES_PATH)
  ? JSON.parse(fs.readFileSync(RUNTIMES_PATH, "utf8"))
  : {};

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  if (url.protocol !== "https:" || url.hostname !== ALLOWED_HOST) {
    throw new Error(`offline_audit_fetch_refused: ${url.origin}`);
  }
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  const pathUpper = url.pathname.toUpperCase();
  const isBaseL2 = pathUpper.includes("BASEL2") || pathUpper.includes("/BASE");
  const isBsc = pathUpper.includes("BSCMAIN") || pathUpper.includes("/BSC");
  const solOwners = {
    "9NEJopisdEHQzvhx5KDtmQGNaFo3TvbjnvhbQoFwvufu": {owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false},
    "9sdSA6pd3cdUWDqpgx2PBCv8DdLzzk6p1GPLT4FpPd87": {owner: "BPFLoaderUpgradeab1e11111111111111111111111", executable: true},
    "4TCvSmkXD5Y4vc3TuY8ut52ckWTnb968aoeDzhpu8Pz6": {owner: "9sdSA6pd3cdUWDqpgx2PBCv8DdLzzk6p1GPLT4FpPd87", executable: false},
    "3aGd4sDxWHLomEUhZwjN1fpEcaM4XqhtwBqmb7W63gSj": {owner: "BPFLoaderUpgradeab1e11111111111111111111111", executable: true},
    "6Go5nHReVJbKzkuu2XbxQvSa5BvonaAxqgjMXQqf6fMP": {owner: "3aGd4sDxWHLomEUhZwjN1fpEcaM4XqhtwBqmb7W63gSj", executable: false},
  };
  const rpcResult = (item) => {
    const method = item?.method;
    let result = null;
    if (method === "eth_chainId") result = isBaseL2 ? "0x2105" : isBsc ? "0x38" : "0x1";
    else if (method === "eth_blockNumber") result = isBaseL2 ? "0x4000000" : isBsc ? "0x8500000" : "0x1a00000";
    else if (method === "eth_getCode") {
      const target = Array.isArray(item?.params) ? String(item.params[0] ?? "").toLowerCase() : "";
      result = OFFLINE_RUNTIMES[target] ?? "0x6000";
    }
    else if (method === "eth_getLogs") result = [];
    else if (method === "eth_call") result = `0x${"0".repeat(64)}`;
    else if (method === "getGenesisHash") result = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    else if (method === "getAccountInfo") {
      const pk = Array.isArray(item?.params) ? String(item.params[0] ?? "") : "";
      const info = solOwners[pk] ?? null;
      result = {context: {slot: 480000000}, value: info ? {owner: info.owner, executable: info.executable, data: ["", "base64"], lamports: 1, rentEpoch: 0} : null};
    } else throw new Error(`offline_audit_unsupported_rpc_method: ${String(method)}`);
    return {jsonrpc: "2.0", id: item?.id ?? null, result};
  };
  const payload = Array.isArray(body) ? body.map(rpcResult) : rpcResult(body);
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {"content-type": "application/json"},
  });
};
