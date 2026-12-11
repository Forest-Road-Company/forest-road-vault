/**
 * The sha256 of bsc-bridge/deployments/bsc-mainnet.json that every chain-1 website build which sets a BNB Chain
 * deployment or primary-mint variable must see (BSC round E spec v2 section 10.3, Corrovera BP-W2-03). Changed only
 * in the manifest's own reviewed commit, together with the manifest; tools/bsc-deployment-manifest.test.mjs requires
 * it to equal the committed manifest's bytes.
 */
export const BSC_MAINNET_MANIFEST_SHA256 = "b84fc5d33869db5c216980f6ced0801199156caa5df48b5568cc2b16de2809ac";
