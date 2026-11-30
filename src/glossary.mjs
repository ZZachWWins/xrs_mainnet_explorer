// Plain-language help for the words a first-time reader meets on the explorer.
// Every entry says what this explorer shows and where the figure comes from.
// Nothing here promises a price, a speed or an outcome, and all of it is plain text.
const entry = (term, short, long) => Object.freeze({term, short, long});

export const GLOSSARY = Object.freeze({
  // The chain
  block: entry('Block',
    'A batch of transactions added to the Xeris chain together.',
    "Each block has a number, a time and the validator that produced it. Blocks follow one another in order, and together they make up the chain's history."),
  slot: entry('Slot',
    "A numbered place in the chain's order; a block's slot is its block number here.",
    'Slot numbers rise as the chain grows, so a higher number means a newer block.'),
  hash: entry('Block hash',
    'A long code that identifies one block.',
    'Each block also records the hash of the block before it, which links the chain together.'),
  'block-time': entry('Block time',
    'The date and time recorded in a block when it was produced.',
    "A transaction's time is the time of its block. Times appear in your own time zone with the zone named, and the age shown beside them, such as 5 mins ago, is rounded."),
  network: entry('Network',
    'Which Xeris chain you are viewing: Mainnet, where real XRS moves, or Testnet, a practice one.',
    'Testnet coins are for testing and have no value. The two chains are separate, so balances and transactions on one do not carry over to the other. The selector at the top of the page shows which one you are on.'),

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
    'The network charge for a transaction, shown only when the node reports one.',
    'If the node gives no fee for a transaction, the explorer marks it unavailable and does not assume it was zero.'),
  direction: entry('Direction',
    'Shows whether the address you are viewing received (IN) or sent (OUT) in a transaction.',
    'SELF means the address sent to itself. A dash means it took part in the transaction without being the sender or the receiver.'),

  // Transaction types
  'native-transfer': entry('Native transfer',
    'A plain payment of XRS from one address to another.',
    'The Amount column shows how much XRS moved. On a wallet page, + marks XRS the wallet received and − marks XRS it sent.'),
  'token-transfer': entry('Token transfer',
    'A transaction that moved a token, not the native coin XRS, between addresses.',
    "Any amount on the row is in raw units, the token's smallest unit, so the number can look much larger than the everyday amount. The token's page gives its name and decimals."),
  'token-mint': entry('Token mint',
    'A transaction that created new units of a token.',
    "Minting adds to the token's supply. Any amount on the row is in raw units."),
  'token-burn': entry('Token burn',
    'A transaction that destroyed units of a token.',
    "Burning lowers the token's supply. Any amount on the row is in raw units."),
  'contract-call': entry('Contract call',
    'A transaction that asked a contract to do something, such as a swap in a pool.',
    'The To column shows the contract that was called. The explorer does not label any amount on these rows as XRS, because a contract can move other assets; open the transaction for the details.'),
  'contract-deploy': entry('Contract deployment',
    'A transaction that put a new contract on the chain.',
    'Once it is recorded, other transactions can use that contract. Open the transaction to see the details the explorer has.'),
  stake: entry('Stake',
    'A transaction that set XRS aside as stake.',
    'The Amount column shows how much XRS was staked. The explorer shows the amount only; it does not show or promise any reward.'),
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
    'The transaction is in a block, but its result has not been confirmed.',
    'Being in a block does not by itself show that every step worked. The label can change to Confirmed, Partial or Failed once the result is known.'),
  'outcome-failed': entry('Failed',
    'The transaction is in a block, but what it asked for did not go through.',
    'A failed transaction stays on the record, which is why it still appears in history. Open it to see the details the explorer has.'),
  'outcome-partial': entry('Partial',
    'Some steps in the transaction succeeded and at least one did not.',
    'Do not assume the whole payment or action went through. Open the transaction to see its separate instructions.'),
  'outcome-recorded': entry('Recorded',
    'The transaction is on record, but the explorer has no verified result for it.',
    'This is a neutral label, not a sign of a problem. The explorer could not check the result, so it does not claim success or failure.'),
  'outcome-success': entry('Success',
    'The live node reports that the transaction succeeded.',
    'This label comes from the live node. The archive uses Confirmed for a transaction whose every step is shown to have worked.'),

  // Addresses and money
  address: entry('Address',
    'The public code for a wallet or account on Xeris, used to send and receive.',
    'Anyone can look up an address and see its balance and transactions. Knowing an address lets someone view it or send to it, not spend from it, and the explorer does not know who owns it.'),
  balance: entry('Balance',
    'How much of a coin or token an address holds at the moment.',
    'On a wallet page it is the XRS the live node reports for that address. It changes whenever the address sends or receives.'),
  'first-activity': entry('First activity',
    'The earliest transaction on record that involves this address.',
    'It marks when the address first appears in recorded history, not when the wallet was created. A wallet can exist before anything is sent to or from it.'),
  xrs: entry('XRS',
    'The native coin of the Xeris network.',
    'XRS is what addresses hold and send, and what validators stake. Amounts can have up to 9 decimal places, and Testnet XRS is for practice and has no value.'),
  xusdc: entry('xUSDC',
    'A dollar token on Xeris that the XRS price is measured against.',
    'The explorer reads the XRS price from one XRS/xUSDC pool and shows 1 xUSDC as 1 US dollar. That is how the explorer displays it, not a promise about what xUSDC can be exchanged for.'),
  'wrapped-xrs': entry('Wrapped XRS',
    'A token that stands for XRS, made by wrapping the native coin.',
    'Wrap XRS and Unwrap XRS transactions turn the coin into this token and back. Its holders are listed with tokens, separately from balances of native XRS.'),
  'fiat-value': entry('Value',
    'What an amount is worth in dollars or your chosen currency, at the current XRS price.',
    'The price comes from the on-chain XRS/xUSDC pool, with 1 xUSDC shown as $1. Other currencies are converted from dollars with a daily reference rate.'),
  'market-cap': entry('Market cap',
    'What all circulating XRS is worth at the current XRS price.',
    'It is the circulating supply multiplied by the XRS price in one on-chain pool. It moves with that price, and it does not mean all of the coins could be sold for that amount.'),
  'circulating-supply': entry('Circulating supply',
    'The amount of XRS reported as unlocked on the chain right now.',
    "The explorer reads it from the network's supply feed and does not work it out itself. If the feed is missing or out of date, the figure is marked unavailable or delayed, not guessed."),

  // Tokens, pools and contracts
  token: entry('Token',
    'An asset created on Xeris, separate from the native coin XRS.',
    'Each token has its own ID, name and supply. Names can look alike, so check the token ID to be sure which one you are looking at.'),
  decimals: entry('Decimals',
    "How many decimal places a token's amounts can have.",
    'XRS has 9. A token with 0 decimals moves only in whole units.'),
  'raw-units': entry('Raw units',
    "An amount counted in a token's smallest unit, before the decimal point is applied.",
    'XRS has 9 decimals, so 1 XRS is 1,000,000,000 raw units. The explorer shows raw units where it does not convert a token amount for display.'),
  holders: entry('Holders',
    'The addresses that hold a token, and how much each one holds.',
    'When the node does not provide a holder list, the explorer says it is unavailable. That does not mean nobody holds the token.'),
  pool: entry('Pool',
    'A contract holding reserves of two assets that people can swap between.',
    'The amounts of the two assets it holds set its price. The XRS price on this explorer comes from one XRS/xUSDC pool, so other markets may show a different figure.'),
  reserves: entry('Reserves',
    'How much of each of its two assets a pool holds at the moment.',
    'Reserves change as people swap through the pool. The balance between the two is what sets the pool price.'),
  contract: entry('Contract',
    'A program stored on the chain that transactions can use.',
    'A swap pool is one kind of contract. A contract page shows its ID, its owner and the state the node reports for it.'),

  // Validators and staking
  validator: entry('Validator',
    'A network participant that stakes XRS and produces blocks.',
    'The Validators page lists each one with its stake and the number of blocks it has proposed. The explorer does not show whether a validator is online right now.'),
  proposer: entry('Proposer',
    'The validator that produced a particular block.',
    'Every block names one proposer. Open its address to see its balance and other activity.'),
  'blocks-proposed': entry('Blocks proposed',
    'How many blocks a validator has produced, as reported by the node.',
    'It is a running count, not a measure of whether the validator is online now.'),
  staking: entry('Staking',
    'Setting XRS aside as stake, as validators do.',
    'Stake and Unstake transactions move XRS into and out of stake. The explorer shows the amounts involved; it does not show or promise any reward.'),
  'total-staked': entry('Total staked',
    'All the XRS currently staked on the network, as reported by the node.',
    'Validators hold stake, and the Validators page shows how much each one has. This figure is the total the live node reports.'),

  // Where the data comes from
  archive: entry('Archive',
    "The explorer's full record of Mainnet history, checked against the node's ledger.",
    'It keeps every block and transaction from the first block on, so older activity stays visible after the live node stops keeping it. It can run behind the newest blocks, and pages say so when it does.'),
  'archive-coverage': entry('Archive coverage',
    'The range of blocks the archive holds, with any gaps it knows about.',
    'Activity newer than the latest archived block is read from the live node until the archive catches up. Gaps are listed, not hidden.'),
  'live-node': entry('Live node',
    'The Xeris node the explorer asks for the newest blocks, balances and network figures.',
    'It keeps only recent transactions, so by itself it cannot show full history. When it is busy or out of reach, the explorer says its figures are delayed and does not make up new ones.'),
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
