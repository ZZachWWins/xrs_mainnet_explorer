import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';

// The device's own locale comes from LANG and LC_ALL when Node starts, so a reader's German or
// Turkish device can only be stood in for by a second process started with them set.
function underLocale(lang, source) {
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', source],
    {cwd: new URL('..', import.meta.url), env: {...process.env, LANG: lang, LC_ALL: lang, LANGUAGE: ''}, encoding: 'utf8'}));
}

test('the limited token listing notice keeps the explorer\'s own number form on a German device', () => {
  const result = underLocale('de_DE.UTF-8', `
    import {createExplorerAPI} from './src/explorer-api.mjs';
    import {NETWORKS} from './src/network.mjs';
    const notices = [];
    const fetchImpl = async url => new Response(JSON.stringify(url.endsWith('/v2/block/slot/27201')
      ? {success: true, data: {slot: 27201, hash: NETWORKS.testnet.checkpointHash}}
      : {success: true, data: [{token_id: 'core'}], total: 64084, truncated: true, next_after: null}), {headers: {'X-Xeris-Network': 'testnet'}});
    await createExplorerAPI('testnet', {fetchImpl, onNotice: message => notices.push(message)}).tokens();
    console.log(JSON.stringify({device: (64084).toLocaleString(), notice: notices[0]}));`);
  // The second process really writes numbers the German way, or this test would prove nothing.
  assert.equal(result.device, '64.084');
  assert.match(result.notice, /from 64,084 registered tokens/);
});
