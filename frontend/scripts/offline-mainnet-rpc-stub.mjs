// Strictly offline JSON-RPC stub used only by verify-base-mainnet-build-offline.mjs.
const ALLOWED_HOST = "sentinel-upstream.invalid";

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  if (url.protocol !== "https:" || url.hostname !== ALLOWED_HOST) {
    throw new Error(`offline_audit_fetch_refused: ${url.origin}`);
  }
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  const rpcResult = (item) => {
    const method = item?.method;
    let result = null;
    if (method === "eth_chainId") result = "0x1";
    else if (method === "eth_blockNumber") result = "0x18e0000";
    else if (method === "eth_getCode") result = "0x6000";
    else if (method === "eth_getLogs") result = [];
    else throw new Error(`offline_audit_unsupported_rpc_method: ${String(method)}`);
    return {jsonrpc: "2.0", id: item?.id ?? null, result};
  };
  const payload = Array.isArray(body) ? body.map(rpcResult) : rpcResult(body);
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {"content-type": "application/json"},
  });
};
