import macSeal from './afterpack-macos-adhoc-seal.mjs';
import hotfixRuntime from './afterpack-hotfix-runtime.mjs';
import contract from '../resources/updater/hotfix-contract.cjs';
export default async function afterPack(context) {
  const macRuntime = await hotfixRuntime(context);
  await macSeal(context);
  if (macRuntime) await contract.verify(macRuntime.resources, macRuntime.files);
}
