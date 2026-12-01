// Plain-language help for the words a first-time reader meets on the explorer.
// Every entry is a short, neutral definition: what the word means and where the
// figure comes from. All of it is plain text.
const entry = (term, short, long) => Object.freeze({term, short, long});

export const GLOSSARY = Object.freeze({
  // The chain
  block: entry('Block',
    'A batch of transactions added to the Xeris chain together.',
    "Each block has a number, a time and the validator that produced it. Blocks follow one another in order, and together they make up the chain's history."),
  slot: entry('Slot',
    "A numbered turn to add a block; on Xeris a block's number is its slot.",
    'Each turn goes to a validator. When a validator misses its turn, that number is skipped, so block numbers can jump.'),
  hash: entry('Block hash',
    'A fingerprint for one block: a long code worked out from everything inside it.',
    'Change anything in the block and the code comes out completely different. Each block also records the hash of the block before it, which links the blocks into one chain.'),
  'block-time': entry('Block time',
    'How long the network takes, on average, to add one new block after the last.',
    'It is worked out from the time written in each block. The Block time chart on the Network page shows every gap, so a slow moment stands out.'),
  network: entry('Network',
    'Which Xeris chain you are viewing: Mainnet Beta, where real XRS moves, or Testnet, a practice one.',
    'The two chains are separate, so balances and transactions on one do not appear on the other. The top of the page names the one you are on, and you can switch at the bottom of any page.'),

  // Transactions
  transaction: entry('Transaction',
    'A signed request recorded on the chain, such as sending XRS or using a token or contract.',
    "Every transaction sits in one block and takes that block's time. Open one to see who signed it, what it asked for and how it ended."),
  signature: entry('Signature',
    'The long code that identifies one transaction.',
    'Each transaction has its own. Paste it into search to find that transaction again, or share it so someone else can look it up.'),
  signer: entry('Signer',
    'The address that signed a transaction and so approved it.',
    'It can differ from the From address of a transfer inside the same transaction.'),
  instruction: entry('Instruction',
    'One step inside a transaction.',
    'A transaction can carry several instructions, such as two transfers. A type followed by +1 means it holds one more instruction besides the one named.'),
  'transaction-fee': entry('Fee',
    'The small amount of XRS the network charges to carry out a transaction.',
    'Fees are not kept in the archive record, so a fee appears only when the live node reports one.'),
  direction: entry('Direction',
    'Shows whether the address you are viewing received (In) or sent (Out) in a transaction.',
    'Self means the address sent to itself. A dash means it took part in the transaction without being the sender or the receiver.'),

  // Transaction types
  'native-transfer': entry('Native transfer',
    'A plain payment of XRS from one address to another.',
    'The Amount column shows how much XRS moved. On a wallet page, + marks XRS the wallet received and − marks XRS it sent.'),
  'token-transfer': entry('Token transfer',
    'A transaction that moved a token, not the native coin XRS, between addresses.',
    "The amount is in whole tokens, with the token's symbol. If the symbol or decimals cannot be read, it is in raw units, the token's smallest unit, with the token's ID."),
  'token-mint': entry('Token mint',
    'A transaction that created new units of a token.',
    "Minting adds to the token's supply. The amount is in whole tokens, with the token's symbol."),
  'token-burn': entry('Token burn',
    'A transaction that destroyed units of a token.',
    "Burning lowers the token's supply. The amount is in whole tokens, with the token's symbol."),
  'contract-call': entry('Contract call',
    'A transaction that asked a contract to do something, such as a swap in a pool.',
    'The To column shows the contract that was called. Open the transaction to see which method it used.'),
  'contract-deploy': entry('Contract deployment',
    'A transaction that put a new contract on the chain.',
    'Once it is recorded, other transactions can use that contract.'),
  stake: entry('Stake',
    "A transaction that moved XRS out of a wallet's spendable balance and into stake.",
    'The Amount column shows how much XRS was staked. Unstake is the same step in reverse.'),
  unstake: entry('Unstake',
    'A transaction that took XRS back out of stake.',
    'The Amount column shows how much XRS was unstaked.'),
  'wrap-xrs': entry('Wrap XRS',
    'A transaction that turned native XRS into the Wrapped XRS token.',
    'The Amount column shows how much XRS was wrapped. Unwrap XRS is the same step in reverse.'),
  'unwrap-xrs': entry('Unwrap XRS',
    'A transaction that turned the Wrapped XRS token back into native XRS.',
    'The Amount column shows how much XRS was unwrapped.'),

  // Outcomes
  'outcome-confirmed': entry('Confirmed',
    'The transaction is in a block and every step in it succeeded.',
    'A transaction can contain several steps, called instructions. Confirmed means the recorded result shows that all of them worked.'),
  'outcome-included': entry('Included',
    'The transaction is in a block and its result is not known yet.',
    'The label changes to Confirmed, Partial or Failed once the result is known.'),
  'outcome-failed': entry('Failed',
    'The transaction is in a block, but what it asked for did not go through.',
    'A failed transaction stays on the record, which is why it still appears in history.'),
  'outcome-partial': entry('Partial',
    'Some steps in the transaction succeeded and at least one did not.',
    'Open the transaction to see its separate instructions.'),
  'outcome-recorded': entry('Recorded',
    'The transaction is on the chain and no result is reported for it.',
    'It is a neutral label, used when the result of a transaction is unknown.'),
  'outcome-success': entry('Success',
    'The live node reports that the transaction succeeded.',
    'This label comes from the live node. The archive uses Confirmed for a transaction whose every step is shown to have worked.'),

  // Addresses and money
  address: entry('Address',
    'The public code for a wallet or account on Xeris, used to send and receive.',
    'Anyone can look up an address and see its balance and transactions. Knowing an address lets someone view it or send to it, not spend from it.'),
  balance: entry('Balance',
    'How much of a coin or token an address holds at the moment.',
    'On a wallet page it is the XRS the live node reports for that address. It changes whenever the address sends or receives.'),
  'first-activity': entry('First activity',
    'The earliest transaction on record that involves this address.',
    'It is the first time the address appears in the chain history, shown with its date and time.'),
  xrs: entry('XRS',
    'The native coin of the Xeris network.',
    'XRS is what addresses hold and send, and what validators stake. Amounts can have up to 9 decimal places.'),
  xusdc: entry('xUSDC',
    'A token on Xeris that this explorer counts as one US dollar when it prices XRS.',
    'The explorer reads the XRS price from the XRS / xUSDC pool and shows 1 xUSDC as 1 US dollar.'),
  'wrapped-xrs': entry('Wrapped XRS',
    'A token that stands for XRS, made by wrapping the native coin.',
    'Wrap XRS and Unwrap XRS transactions turn the coin into this token and back. Its holders are listed with tokens, separately from balances of native XRS.'),
  'fiat-value': entry('Value',
    'What an amount is worth in dollars or your chosen currency, at the current XRS price.',
    'The price comes from the on-chain XRS / xUSDC pool, with 1 xUSDC shown as $1. Other currencies are converted from dollars with a daily reference rate.'),
  'market-cap': entry('Market cap',
    'What all circulating XRS is worth at the current XRS price.',
    'It is the circulating supply multiplied by the XRS price in one on-chain pool, and it moves with that price.'),
  'circulating-supply': entry('Circulating supply',
    'The XRS that is free to move right now, not locked away.',
    "The figure comes from the network's supply feed. Market cap is this amount multiplied by the XRS price."),

  // Tokens, pools and contracts
  token: entry('Token',
    'An asset created on Xeris, separate from the native coin XRS.',
    'Each token has its own ID, name and supply. The token ID is what tells apart two tokens with similar names.'),
  decimals: entry('Decimals',
    "How many decimal places a token's amounts can have.",
    'XRS has 9 and xUSDC has 6, so 1 xUSDC is 1,000,000 raw units. A token with 0 decimals moves only in whole units.'),
  'raw-units': entry('Raw units',
    "An amount counted in a token's smallest unit, before the decimal point is applied.",
    "XRS has 9 decimals, so 1 XRS is 1,000,000,000 raw units. Lists show a token's amount in raw units only when its symbol or decimals cannot be read."),
  holders: entry('Holders',
    'The addresses the live node lists as holding some of this token.',
    "The count on a token's page is the number of addresses in that list. Units held in a pool are counted in the pool's reserves, which is why a token can have a supply and 0 holders."),
  pool: entry('Pool',
    'A contract holding reserves of two assets that people can swap between.',
    'The amounts of the two assets it holds set its price. The XRS price on this explorer comes from the XRS / xUSDC pool.'),
  reserves: entry('Reserves',
    'How much of each of its two assets a pool holds at the moment.',
    'Reserves change as people swap through the pool. The balance between the two is what sets the pool price.'),
  contract: entry('Contract',
    'A program stored on the chain that transactions can use.',
    'A swap pool is one kind of contract. A contract page shows its ID, its owner and the state the node reports for it.'),

  // Validators and staking
  validator: entry('Validator',
    'An address that has staked XRS and takes turns adding new blocks to the chain.',
    'The Validators page lists each one with its stake and the number of blocks it has proposed.'),
  proposer: entry('Proposer',
    'The validator that produced a particular block.',
    'Every block names one proposer. Open its address to see its balance and other activity.'),
  'blocks-proposed': entry('Lifetime blocks proposed',
    'How many blocks a validator has produced since it began, as reported by the node.',
    'It is a running count that rises each time the validator produces a block.'),
  staking: entry('Staking',
    'Setting XRS aside so it cannot be spent until it is taken back out.',
    "Validators stake XRS to take their turns producing blocks. Stake and Unstake transactions move XRS into and out of stake, and the Validators page shows each one's stake."),
  'total-staked': entry('Total staked',
    'All the XRS currently staked on the network, as reported by the node.',
    'Validators hold stake, and the Validators page shows how much each one has. This figure is the total the live node reports.'),

  // Where the data comes from
  archive: entry('Archive',
    "The explorer's own copy of every Mainnet block and transaction, checked against the network's records.",
    'It keeps every block and transaction from the first block on, so older activity stays visible after the live node stops keeping it. It can run behind the newest blocks, and pages say so when it does.'),
  'archive-coverage': entry('Archive coverage',
    'The range of blocks the archive holds, with any gaps it knows about.',
    'Activity newer than the latest archived block is read from the live node until the archive catches up.'),
  'live-node': entry('Live node',
    'The Xeris node the explorer asks for the newest blocks, balances and network figures.',
    'It keeps only recent transactions, so full history comes from the archive.'),

  // The Network page
  'transactions-per-second': entry('Transactions per second',
    'How many transactions the network handled each second, on average, over the last minute.',
    'It is counted from the blocks themselves: every transaction in the last minute of blocks, spread over that minute. A quiet network shows 0.'),
  'validators-producing': entry('Validators producing',
    "How many of the network's validators made at least one of the blocks shown.",
    'When it reads 3 of 3, every validator took part. When the first number is lower, the Validators table on the same page names the ones that made none of these blocks.'),
  'response-time': entry('Response time',
    'How long your browser took to fetch the newest blocks from the Xeris network.',
    'It is timed on your own device, so your internet connection affects it as well as the network. The figure is the average of the latest fetches.'),
  'lifetime-transactions': entry('Lifetime transactions',
    'A count of every transaction since the very first block, not only recent ones.',
    'On the Overview and Network pages it covers the whole chain. On a wallet page it counts only the transactions that involve that wallet.'),
  'xrs-price': entry('XRS price',
    'What one XRS is worth right now, read from the XRS / xUSDC pool on Xeris.',
    "It is the pool's current rate, with 1 xUSDC shown as $1, so it moves whenever someone swaps there. Other currencies are converted from dollars."),
  'stake-share': entry('Share of stake',
    "This validator's part of all the XRS staked by the validators listed.",
    "It is the validator's stake divided by the stake of every listed validator, so together the shares make up the whole."),
  'missed-turn': entry('Missed turn',
    'A turn when the validator due to add the next block did not add one.',
    'Each block number is one turn, so a missed turn leaves a gap in the numbers and a longer wait before the next block.'),

  // A wallet's charts
  'active-for': entry('Active for',
    "How many days lie between this wallet's first transaction and its latest, both counted.",
    'Days with no activity in between are included, which is why Days active can be lower.'),
  'days-active': entry('Days active',
    'How many different days this wallet took part in at least one transaction.',
    "It covers the wallet's whole history, whichever range is picked, and counts days in your own time zone."),
  'longest-streak': entry('Longest streak',
    'The most days in a row on which this wallet took part in a transaction.',
    "Like Days active, it covers the wallet's whole history, not only the range picked. The dates under it show when the streak ran."),
  'balance-history': entry('Balance over time',
    'How much XRS this wallet held after each transfer in the range.',
    "It is worked out backwards from today's balance, one transfer at a time, so the last point matches the balance shown at the top."),
  'xrs-in-out': entry('XRS in and out',
    'How much XRS came into this wallet and went out of it, day by day.',
    'Received is drawn above the line, sent below it, and Net is the difference. On long ranges one bar covers several days. Staking and wrapping count too.'),
  'activity-calendar': entry('Activity by day',
    'A calendar of the last three months: each square is one day, and a stronger color means more transactions.',
    'Columns are weeks and rows are days of the week, in your own time zone. The plainest squares are days with none.'),

  // Lists and records
  wallet: entry('Wallet',
    'An address on Xeris and what it holds, such as XRS and tokens.',
    'A wallet is known only by its address. The Wallets page lists the wallets the network reports, with the XRS each one holds.'),
  'transaction-type': entry('Type',
    'What kind of action a transaction is, such as a payment, a contract call or staking.',
    "Native transfer is a plain payment in XRS, the chain's own coin. A +1 or +2 after a type counts the extra actions the transaction holds."),
  outcome: entry('Outcome',
    'Whether a transaction did what it asked for.',
    'Confirmed means every step worked, Partial means only some did and Failed means it did not go through. Pending or Queued means it is not in a block yet.'),
  'outcome-pending': entry('Pending',
    'The transaction has been sent but is not in a block yet.',
    'It moves nothing until a block includes it. Queued means the same: it is still waiting its turn.'),
  'system-program': entry('System program',
    'The built-in program on Xeris that carries out plain XRS transfers.',
    'Its address is a row of 1s. Native transfers go through it rather than through a contract someone deployed.'),
  'post-quantum-transfer': entry('Post-quantum transfer',
    'A transfer signed with a newer kind of signature built to hold up against future quantum computers.',
    'Apart from how it is signed, it is a transfer like any other: open it to see who sent it and who received it.'),
  'private-transfer': entry('Private transfer',
    'A transfer whose amount is kept hidden from public view.',
    'The explorer shows that it happened, and who took part when the record names them, but not the amount.'),
  attestation: entry('Attestation',
    'A signed statement an address records on the chain, not a payment.',
    'Open the transaction to see which address submitted it.'),

  // More on tokens, pools and contracts
  'total-supply': entry('Total supply',
    'How much of this token exists right now.',
    'It rises when new units are minted and falls when units are burned.'),
  'token-id': entry('Token ID',
    'The name a token is registered under on Xeris, such as xeris_usdc.',
    'Anyone can copy a name or a symbol. No one can copy an ID, so the ID is how to tell tokens apart.'),
  liquidity: entry('Liquidity',
    'The tokens a pool holds, ready for people to swap against.',
    "Here it is the same as the pool's reserves. The more a pool holds, the less one swap moves its price."),
  'pool-fee': entry('Pool fee',
    'The part of every swap through this pool that is taken as a fee.',
    "It is set in the pool's contract. Tables list it under Fee."),
  'contract-owner': entry('Contract owner',
    "The address the chain records as this contract's owner.",
    'A contract run by the network itself shows protocol here instead of an address.'),

  // The Tokens list and the Xeris list
  'lifetime-tokens': entry('Lifetime tokens created',
    'How many tokens have been made on this network since its first block.',
    "A token stays on the network once it is made, so this count only goes up. It includes tokens that have none left."),
  'token-order': entry('Order',
    'How the list of tokens is sorted.',
    "Most receiving wallets puts first the tokens the most different wallets have received. Newest first starts with the latest made. In order of token ID follows the network's own list."),
  'xeris-list': entry('Xeris list',
    'Tokens whose ID the Xeris team has checked, since anyone can copy a name but not an ID.',
    '"Made by the Xeris network" marks the network\'s own tokens. "Checked by Xeris" marks a project token whose ID the team checked against what its maker published. Tokens are added by hand, so a new token is not listed until the team adds it.'),
  'network-token': entry('Network token',
    'A token made by the Xeris network itself: Xeris USD Coin (xUSDC) and Wrapped XRS (wXRS).',
    "The network's own tokens are on the Xeris list. xUSDC has the ID xeris_usdc and wXRS has the ID xrs_native."),
  'lookalike-token': entry('Copy of a network token',
    "A token whose symbol or name copies one of the network's own tokens.",
    "It has an ID of its own, not the real token's. Lists show that ID after its symbol, and its price is shown only in its own pool's terms."),
  'receiving-wallets': entry('Lifetime receiving wallets',
    'How many different wallets have ever received this token.',
    "It counts a mint or a send that went through, over the chain's whole life. Trades in pools and launches are not counted here."),
  'search-order': entry('Search order',
    'How the tokens found are sorted.',
    'The Xeris list comes first, then the token with that ID, then tokens whose symbol or name is just what you typed, oldest first. Partial matches follow. Being older does not make a token the real one: only the ID tells them apart.'),
  'launch-starter': entry('Started by',
    "The wallet that started this token's launch.",
    'The launch contract records it. A copy has its own launch and its own starter, so compare this wallet with the one the project names.'),

  // One token
  'lifetime-issued': entry('Lifetime issued',
    'All the units of this token ever issued.',
    'It includes any units burned since. Total supply is what exists now.'),
  'supply-limit': entry('Supply limit',
    'The largest total supply this token is allowed to reach.',
    'The network keeps this limit with the token. New units can be issued until the total supply reaches it.'),
  'mint-authority': entry('Right to issue more',
    'The wallet or contract the network lets issue new units of this token.',
    'The network names this wallet or contract as the one that may issue new units. "No one" means the network names nobody with this right.'),
  launchpad: entry('Launch',
    'A sale that starts a new token, run by a launch contract.',
    'People buy the token from the launch contract until the launch reaches its goal. Then the token moves to a pool, where anyone can swap it.'),
  'launch-goal': entry('Launch goal',
    'How much XRS a launch raises before its token moves to a pool.',
    'Once the launch has raised this much, it finishes and the token trades in a pool. "Raised so far" shows how close it is.'),
  'pool-price': entry('Price in a pool',
    'What one token costs in a pool, worked out from what the pool holds.',
    'It is what the pool holds of the other token divided by what it holds of this one. A money value comes from that and the XRS / xUSDC pool.'),
  'price-floor': entry('Pool too small',
    'A pool too small to give this token a price in money.',
    'A pool needs at least 1,000 XRS, or as much in xUSDC, on its other side. In a smaller pool, one swap can move the price a long way.'),
  'token-value': entry('Token value',
    'What this amount would fetch right now.',
    "Most tokens are counted at what their pool would pay for the whole amount right now, after the pool's fee. A large amount moves the price, so it fetches less per token than a small one. wXRS is counted at the XRS price and xUSDC as dollars."),
  'holders-count': entry('Wallets holding it',
    'How many wallets hold some of this token.',
    'It counts the holders the network lists. Tokens sitting in a pool are not counted as held by a wallet.'),
  'in-pools': entry('In pools',
    "How much of the total supply sits in pools.",
    "It adds up this token's side of every pool that holds it, as a share of the total supply."),
  'token-movements': entry('Movements',
    'Every issue, send and burn of this token.',
    "Trades in a pool are listed on the pool's page. A launch contract's page shows how much it has raised and how many trades it has had."),
  'lifetime-sends': entry('Lifetime sends',
    'How many times this token was sent from one wallet to another and the send went through.',
    "Over the chain's whole life. Trades in pools and launches are not sends, so they are not counted here."),
  'lifetime-burned': entry('Lifetime burned',
    'All the units of this token ever burned.',
    'Burned units no longer exist. It is shown only when the issues and burns counted add up to the total supply now.'),
  'last-moved': entry('Last moved',
    'The last issue, send or burn of this token that went through.',
    'Trades in pools and launches are not counted here, so a token can still be traded after this.'),
  'day-change': entry('Last 24 hours',
    'How the price in this pool moved, and how many trades the pool had, in the last 24 hours.',
    "It compares the price in the pool now with its price 24 hours ago. It is in the pool's own terms, not money: a token priced in wXRS also moves in money when XRS does."),
  'wallet-tokens': entry('Tokens of a wallet',
    'Tokens this wallet has received, sent or burned.',
    'Only moves that went through are counted. Tokens it got only through trades in pools and launches are not listed yet.'),

  // A pool's trades
  'pool-trades': entry('Trades',
    'Every trade in this pool that went through.',
    "Each row is one change to what the pool holds: a trade, liquidity added, or the pool's creation. Trades that failed are not listed. What came out is worked out by replaying the pool's rule on every confirmed trade."),
  'trade-wallet': entry('Wallet that signed',
    'The wallet that signed the trade.',
    'The network does not report which wallet paid or received in a pool trade. This is the wallet that signed the transaction.'),

  // The watchlist
  'last-visit': entry('Your last visit',
    'When you last opened this page.',
    'A visit ends when this page has not been opened for half an hour, or half a day after it began. Reloading the page during a visit keeps the same changes in view. It is kept in this browser only.'),
});

/** The entry for an id, or null. Ids arrive from markup and routes, so only exact own keys match. */
export function glossaryEntry(id) {
  return typeof id === 'string' && Object.hasOwn(GLOSSARY, id) ? GLOSSARY[id] : null;
}

const GAP = 8, EDGE = 12, SHEET = 'sheet';
let sequence = 0;     // note ids stay unique across every glossary on the page
let closeOpen = null; // the one open note; opening another closes it

/** Under its button when there is room, above when there is not, inside the viewport either way. */
function notePosition(anchor, note, viewport) {
  const clamp = (value, low, high) => Math.max(low, Math.min(value, Math.max(low, high)));
  const below = anchor.top + anchor.height + GAP, above = anchor.top - GAP - note.height, lowest = viewport.height - EDGE - note.height;
  return {left: clamp(anchor.left + anchor.width / 2 - note.width / 2, EDGE, viewport.width - EDGE - note.width),
    top: below <= lowest || above < EDGE ? clamp(below, EDGE, lowest) : above};
}

/**
 * Term wraps a label and adds a small "?" that opens its definition; Hint is the
 * "?" alone, for table headers. An unknown id adds nothing, so a label is never lost.
 */
export function createGlossary(React, options) {
  // `options.document` is for tests; anything else, null included, means the page's own document.
  const h = React.createElement, doc = options?.document ?? globalThis.document;
  // A press on the help text must not sort the column or open the row its "?" sits in.
  const keepPress = event => { event?.stopPropagation?.(); };

  function Hint({id}) {
    const item = glossaryEntry(id);
    const [open, setOpen] = React.useState(false), [place, setPlace] = React.useState(null);
    const root = React.useRef(null), button = React.useRef(null), note = React.useRef(null), self = React.useRef(null);
    if (!self.current) self.current = {noteId: 'glossary-note-' + ++sequence, close: () => setOpen(false)};
    const shown = open && item !== null;

    React.useEffect(() => {
      // An id can follow page data. Once it is no longer an entry the note is closed for good,
      // so it cannot reappear by itself later or sit beside another open note.
      if (!shown) { if (open) setOpen(false); return undefined; }
      const mine = self.current.close, view = doc?.defaultView ?? null;
      let measurable = true;
      // The top layer keeps the note clear of scrolling tables and clipped cards.
      try { note.current?.showPopover?.(); } catch { /* it still opens in place */ }
      const within = target => { try { return Boolean(root.current?.contains?.(target)); } catch { return false; } };
      const position = () => {
        if (!measurable) return;
        try {
          const anchor = button.current.getBoundingClientRect(), box = note.current.getBoundingClientRect();
          const width = doc.documentElement?.clientWidth || view?.innerWidth, height = doc.documentElement?.clientHeight || view?.innerHeight;
          if (![anchor.left, anchor.top, anchor.width, anchor.height, box.left, box.top, width, height].every(Number.isFinite) ||
              !(box.width > 0 && box.height > 0 && width > 0 && height > 0)) throw new Error('No layout to measure');
          // Once its button has scrolled out of view the note has nothing left to point at.
          if (anchor.top + anchor.height < 0 || anchor.top > height || anchor.left + anchor.width < 0 || anchor.left > width) { setOpen(false); return; }
          // "left: 0; top: 0" is the viewport in the top layer, but a transformed ancestor without it.
          const style = note.current.style, wanted = notePosition(anchor, box, {width, height});
          const left = Math.round(wanted.left - (box.left - (parseFloat(style?.left) || 0)));
          const top = Math.round(wanted.top - (box.top - (parseFloat(style?.top) || 0)));
          setPlace(previous => previous && previous.left === left && previous.top === top ? previous : {left, top});
        } catch { measurable = false; setPlace(SHEET); }
      };
      const onKey = event => {
        if (event?.key !== 'Escape') return;
        const focused = doc?.activeElement;
        setOpen(false);
        // Hand focus back only when it would otherwise be lost; never take it from another control.
        if (!focused || focused === doc?.body || within(focused)) try { button.current?.focus?.(); } catch { /* focus is optional */ }
      };
      const onOutside = event => { if (!within(event?.target)) setOpen(false); };
      position();
      const bound = [[doc, 'keydown', onKey, false], [doc, 'pointerdown', onOutside, true], [doc, 'focusin', onOutside, false],
        [view, 'resize', position, false], [view, 'scroll', position, true]];
      for (const [target, type, handler, capture] of bound) try { target?.addEventListener?.(type, handler, capture); } catch { /* listeners are optional */ }
      // The note can change size after it opens (a web font arrives, its text is translated).
      let sizes = null;
      try { if (view?.ResizeObserver && note.current) { sizes = new view.ResizeObserver(position); sizes.observe(note.current); } } catch { sizes = null; }
      return () => {
        if (closeOpen === mine) closeOpen = null;
        for (const [target, type, handler, capture] of bound) try { target?.removeEventListener?.(type, handler, capture); } catch { /* already gone */ }
        try { sizes?.disconnect(); } catch { /* already gone */ }
      };
    }, [shown]);

    if (!item) return null;
    const {noteId, close} = self.current;
    const toggle = event => {
      // A help button never triggers the row, link or sortable header it sits in.
      event?.preventDefault?.(); event?.stopPropagation?.();
      if (shown) { setOpen(false); return; }
      if (closeOpen && closeOpen !== close) closeOpen();
      closeOpen = close;
      setPlace(null); setOpen(true);
    };
    const placed = place !== null && place !== SHEET;
    return h('span', {className: 'glossary-hint', ref: root},
      h('button', {type: 'button', className: 'glossary-button', ref: button, 'aria-label': `What is ${item.term}?`,
        'aria-expanded': shown ? 'true' : 'false', 'aria-describedby': shown ? noteId : undefined, onClick: toggle},
        h('span', {className: 'glossary-mark', 'aria-hidden': 'true'}, '?')),
      // The live region is always present, so the note is read out when it appears.
      h('span', {className: 'glossary-live', 'aria-live': 'polite'}, shown ? h('span', {role: 'note', id: noteId, ref: note, popover: 'manual',
        className: 'glossary-popover' + (placed ? ' is-placed' : place === SHEET ? ' is-sheet' : ''),
        style: placed ? {left: place.left + 'px', top: place.top + 'px'} : undefined, onClick: keepPress},
        h('strong', {className: 'glossary-popover-term'}, item.term),
        h('span', {className: 'glossary-popover-short'}, item.short),
        h('span', {className: 'glossary-popover-long'}, item.long)) : null));
  }

  function Term({id, children}) {
    const item = glossaryEntry(id);
    if (!item) return children ?? null;
    const label = children === undefined || children === null ? [item.term] : Array.isArray(children) ? children : [children];
    return h('span', {className: 'glossary-term'}, ...label, h(Hint, {id}));
  }

  return {Term, Hint};
}
