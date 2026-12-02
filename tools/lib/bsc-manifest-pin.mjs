/**
 * The sha256 of bsc-bridge/deployments/bsc-mainnet.json that every chain-1 website build which sets a BNB Chain
 * deployment or primary-mint variable must see (BSC round E spec v2 section 10.3, Corrovera BP-W2-03). Changed only
 * in the manifest's own reviewed commit, together with the manifest; tools/bsc-deployment-manifest.test.mjs requires
 * it to equal the committed manifest's bytes.
 */
export const BSC_MAINNET_MANIFEST_SHA256 = "1c32a845d089f728f04e1dd320671162a268667e8823f5e848cd47ae7c9d0124";
