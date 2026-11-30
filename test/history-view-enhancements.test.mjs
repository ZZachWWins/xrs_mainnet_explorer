import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {adjacentArchivedSlots,formatHistoryTimestamp,formatRawXrs,instructionAmount,instructionLabel,relativeHistoryAge,shortIdentifier,activityCsv,CSV_COLUMNS,CSV_TOKEN_COLUMNS} from '../src/history-views.mjs';
import {activityFromArchive} from '../src/activity.mjs';
import {csvTokenCells} from '../src/token-amounts.mjs';
import {searchDestination} from '../src/navigation.mjs';
import {transactionStatus} from '../src/view-loaders.mjs';

test('history presentation preserves exact identifiers, timestamps and native u64 amounts',()=>{
  // One way of shortening everywhere: six characters, an ellipsis, six characters.
  assert.equal(shortIdentifier('a'.repeat(40)),'aaaaaa…aaaaaa');assert.equal(shortIdentifier('a'.repeat(13)),'a'.repeat(13));
  assert.equal(formatRawXrs('18446744073709551615'),'18,446,744,073.709551615 XRS');
  assert.equal(formatRawXrs('1'),'0.000000001 XRS');
  assert.equal(formatRawXrs('not-an-integer'),null);
  assert.equal(formatRawXrs('18446744073709551616'),null);
  assert.equal(formatRawXrs('9'.repeat(100_000)),null);
  assert.equal(formatRawXrs('01'),null);
  assert.equal(formatHistoryTimestamp(1_800_000_000_000),'2027-01-15T08:00:00.000Z');
  assert.equal(relativeHistoryAge(1_799_999_880_000,1_800_000_000_000),'2m ago');
});

test('adjacent archive navigation never links into declared coverage gaps',()=>{
  const coverage={indexed_from:1,tip:{slot:20},gaps:[{from:9,to:11}]};
  assert.deepEqual(adjacentArchivedSlots(8,coverage),{previous:7,next:null,previousState:'available',nextState:'unavailable'});
  assert.deepEqual(adjacentArchivedSlots(12,coverage),{previous:null,next:13,previousState:'unavailable',nextState:'available'});
  assert.deepEqual(adjacentArchivedSlots(20,coverage),{previous:19,next:null,previousState:'available',nextState:'boundary'});
  assert.deepEqual(adjacentArchivedSlots(1,coverage),{previous:null,next:2,previousState:'boundary',nextState:'available'});
});

test('history instruction summaries never denominate unknown token precision as native XRS',()=>{
  assert.equal(instructionLabel({type:'native_transfer'}),'Native transfer');
  assert.equal(instructionAmount({type:'native_transfer',amount_raw:'1000000000'}),'1 XRS');
  assert.equal(instructionAmount({type:'token_transfer',amount_raw:'1000000000'}),'1000000000 raw units');
  assert.equal(instructionAmount({type:'unparsed_instruction'}),'—');
});

test('token amounts keep their raw units in amount and amount_unit, and gain symbol, decimals and whole tokens',()=>{
  const W='A'.repeat(44),O='B'.repeat(44);
  const tx=(n,decoded)=>({signature:String(n).padStart(88,'S'),slot:10+n,signer:W,status:'confirmed',instructions:[{index:0,decoded}]});
  const rows=[activityFromArchive(tx(1,{type:'token_transfer',token_id:'lp_mvmnt_764612',from:W,to:O,amount_raw:'12500000000'})),
    activityFromArchive(tx(2,{type:'token_mint',token_id:'zero_dec',to:O,amount_raw:'7'})),
    activityFromArchive(tx(3,{type:'token_burn',token_id:'unread',from:W,amount_raw:'5'})),
    activityFromArchive(tx(4,{type:'native_transfer',from:W,to:O,amount_raw:'1000000000'}))];
  const metas=new Map([['lp_mvmnt_764612',{token_id:'lp_mvmnt_764612',symbol:'MVMNT',name:'Movement',decimals:9}],['zero_dec',{token_id:'zero_dec',symbol:'=Z',name:'Zero',decimals:0}]]);
  const cells=line=>[...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(match=>match[1].replace(/""/g,'"'));
  const lines=activityCsv(rows,{tokenCells:row=>csvTokenCells(row.units,row.token,metas.get(row.token))}).trimEnd().split('\r\n').map(cells);
  assert.deepEqual(lines[0],[...CSV_COLUMNS,...CSV_TOKEN_COLUMNS]);
  assert.deepEqual(CSV_TOKEN_COLUMNS,['token_symbol','token_decimals','amount_tokens']);
  assert.deepEqual(lines[1].slice(7),['12500000000','raw units','','','Confirmed','lp_mvmnt_764612','MVMNT','9','12.5']);
  // A symbol that looks like a formula is neutralised like every other cell.
  assert.deepEqual(lines[2].slice(7),['7','raw units','','','Confirmed','zero_dec',"'=Z",'0','7']);
  assert.deepEqual(lines[3].slice(7),['5','raw units','','','Confirmed','unread','','',''],'a token that could not be read keeps its raw units only');
  assert.deepEqual(lines[4].slice(7),['1','XRS','','','Confirmed','','','',''],'an XRS amount has no token columns filled');
  // Without the token writer the file is the 13 columns it always was; a writer that throws leaves the cells empty.
  assert.equal(activityCsv(rows).split('\r\n')[0],CSV_COLUMNS.map(name=>`"${name}"`).join(','));
  assert.deepEqual(cells(activityCsv(rows,{tokenCells:()=>{throw new Error('x');}}).split('\r\n')[1]).slice(-3),['','','']);
});

test('pool search opens the existing read-only contract detail and included transactions remain outcome-neutral',()=>{
  assert.equal(searchDestination('xrs-xusdc-mainnet-v1','pool'),'/contract/xrs-xusdc-mainnet-v1');
  assert.deepEqual(transactionStatus('included'),{label:'Included',color:'text-text-dim',term:'outcome-included'});
});

test('built explorer carries compact mobile network, navigation and history table protections',async()=>{
  const css=await readFile(new URL('../dist/explorer.css',import.meta.url),'utf8');
  const history=await readFile(new URL('../dist/history-views.mjs',import.meta.url),'utf8');
  assert.match(css,/@media\(max-width:480px\)[\s\S]*\.network-bar\{display:grid;grid-template-columns:minmax\(0,1fr\)/);
  assert.match(css,/@media\(max-width:900px\)[\s\S]*\.explorer-navigation\.is-open\{display:grid/);
  assert.match(css,/\.history-table-wrap:focus-visible/);
  assert.match(css,/\.history-table td\[data-label\]::before\{content:attr\(data-label\)/);
  assert.match(css,/\.accounts-copy\{min-height:44px/);
  assert.match(css,/\.history-copy svg,\.accounts-copy svg\{/);
  assert.match(history,/viewBox:'0 0 24 24'/);
  assert.doesNotMatch(history,/aria-live':'polite'\},text\)/);
});
