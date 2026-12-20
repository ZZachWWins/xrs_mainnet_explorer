"""Reproducible local build from the user's recovered compiled UI export.

Keep vendor/ byte-for-byte; scoped asserted transforms repair the data boundary
and known inaccurate labels/defaults. The original editable React source was
not included in the supplied deployment. The static UI build needs no downloads;
the Netlify history Function uses the pinned SDK dependency.
"""
import hashlib
import json
import os
import re
import sys
import types
from pathlib import Path

# The patch modules are read from source on every build: a bytecode cache checked
# only by whole-second mtime and size can hide a quick edit.
sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parent
DIST = ROOT / 'dist'
VENDOR = ROOT / 'vendor'
MANIFEST = 'build-manifest.json'
# The module graph bootstrap.mjs loads before anything else runs: its CORE list and every module
# those import statically (token-ids.mjs comes in through explorer-api.mjs and navigation.mjs).
# test/startup.test.mjs holds this list equal to that graph.
CORE_MODULES = ('network.mjs', 'accounts.mjs', 'explorer-api.mjs', 'view-loaders.mjs', 'navigation.mjs', 'history-client.mjs',
                'history-views.mjs', 'asset-mark.mjs', 'activity.mjs', 'trade-details.mjs', 'chain-time.mjs', 'numbers.mjs', 'experience.mjs', 'connection-recovery.mjs', 'page-kit.mjs', 'token-ids.mjs')
# Experience modules are optional at runtime; the ones that exist are published.
OPTIONAL_MODULES = ('money.mjs', 'money-views.mjs', 'rates.mjs', 'theme.mjs', 'i18n.mjs', 'glossary.mjs', 'plain.mjs', 'labels.mjs',
                    'footer.mjs', 'site-links.mjs', 'currencies.mjs', 'languages.mjs')
# Modules of one page, published but never preloaded: bootstrap.mjs fetches them when that
# page opens, so they cannot slow the first paint of any other page. The token modules other than
# token-ids.mjs are here: token-views.mjs (through market-views.mjs) imports them, and history-views.mjs
# loads token-amounts.mjs only when a list shows a token amount. verified-tokens.mjs is published with
# the checked data/verified-tokens.json written into it (publish_verified_tokens).
PAGE_MODULES = ('network-views.mjs', 'telemetry.mjs', 'charts.mjs', 'wallet-views.mjs', 'wallet-insights.mjs',
                'market-views.mjs', 'ecosystem-views.mjs', 'validator-views.mjs', 'wallets-views.mjs', 'watchlist.mjs', 'price-history.mjs',
                'token-fold.mjs', 'verified-tokens.mjs', 'token-value.mjs', 'token-views.mjs', 'token-amounts.mjs',
                'pool-trades.mjs', 'token-watch-check.mjs')
PATCH_MODULES = ('ui_money', 'ui_home', 'ui_text', 'ui_numbers')
# A classic script, so it still runs when the module graph cannot load at all.
STARTUP_GUARD = r"""// If /bootstrap.mjs fails to load or never starts, the loader turns into a short
// message with a Refresh button instead of spinning forever. bootstrap.mjs sets
// XerisExplorerStarted as its first statement and takes over from there.
(function () {
  'use strict';
  var shown = false, timer;
  function fail() {
    if (shown || window.XerisExplorerStarted === true) return;
    var loader = document.getElementById('startup-loader'), root = document.getElementById('root');
    if (!loader || !root) return;
    shown = true; clearTimeout(timer);
    var panel = document.createElement('main'), heading = document.createElement('h1'), button = document.createElement('button');
    panel.className = 'connection-panel'; panel.id = 'explorer-content'; panel.tabIndex = -1;
    heading.textContent = 'The explorer could not be loaded';
    button.type = 'button'; button.textContent = 'Refresh';
    button.addEventListener('click', function () { location.reload(); });
    panel.appendChild(heading); panel.appendChild(button);
    // The failure is announced, the skip link points at it, and the keyboard lands on it.
    panel.setAttribute('role', 'alert');
    var lost = !document.activeElement || document.activeElement === document.body || document.activeElement === loader;
    root.replaceChildren(panel); root.setAttribute('aria-busy', 'false'); loader.hidden = true;
    var skip = document.getElementById('skip-to-content');
    if (skip) skip.href = '#explorer-content';
    if (lost) try { panel.focus({preventScroll: true}); } catch (error) { /* focus is a nicety */ }
    var choices = document.querySelectorAll('#network-selector button[data-network]');
    for (var i = 0; i < choices.length; i++) choices[i].addEventListener('click', function (event) {
      var name = event.currentTarget.getAttribute('data-network');
      if (name !== 'mainnet' && name !== 'testnet') return;
      var url = new URL(location.href); url.searchParams.set('network', name);
      location.assign('/' + url.pathname.replace(/^[\\/]+/, '') + url.search + url.hash);
    });
  }
  var fromBootstrap = function (value) { return typeof value === 'string' && /\/bootstrap\.mjs$/.test(value.split('?')[0]); };
  window.addEventListener('error', function (event) {
    var target = event.target;
    if ((target && target.tagName === 'SCRIPT' && fromBootstrap(target.src)) || fromBootstrap(event.filename)) fail();
  }, true);
  timer = setTimeout(fail, 20000);
})();
"""


def load_source_module(name):
    """Imports ROOT/name.py from its current text, never from a cached copy."""
    path = ROOT / f'{name}.py'
    module = types.ModuleType(name)
    module.__file__ = str(path)
    exec(compile(path.read_text(), str(path), 'exec'), module.__dict__)
    return module


class Output:
    """Writes into dist/ and remembers every file it wrote, so the manifest lists
    exactly this build and files an earlier build wrote but this one did not can go."""

    def __init__(self, dist):
        self.dist, self.written = dist, set()

    def write_bytes(self, relative, data):
        target = self.dist / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        # Written beside the target and renamed, so a server reading dist/ during a
        # build never sees half a file.
        temporary = target.with_name(f'.{target.name}.{os.getpid()}.tmp')
        temporary.write_bytes(data)
        os.replace(temporary, target)
        self.written.add(Path(relative).as_posix())

    def write_text(self, relative, text):
        self.write_bytes(relative, text.encode())

    def copy(self, source, relative):
        self.write_bytes(relative, Path(source).read_bytes())

    def remove_stale(self, previous):
        """Deletes files the previous build listed and this one did not write. Anything
        else in dist/ was not written by this script and is left alone."""
        removed = []
        for relative in sorted(set(previous) - self.written):
            target = (self.dist / relative).resolve()
            if self.dist.resolve() not in target.parents or not target.is_file():
                continue
            target.unlink()
            removed.append(relative)
            parent = target.parent
            while parent != self.dist.resolve() and not any(parent.iterdir()):
                parent.rmdir()
                parent = parent.parent
        return removed


def previous_files(dist):
    try:
        files = json.loads((dist / MANIFEST).read_text()).get('files', {})
        return [name for name in files if isinstance(name, str)]
    except (OSError, ValueError, AttributeError):
        return []


# The names directory: data/names.json, edited by hand, names addresses the owner vouches
# for. A file that breaks a rule stops the build; src/labels.mjs applies the same rules again
# in the page (its RESERVED_NAMES, RESERVED_WORDS, NAME_PATTERN and NAME_LIMITS).
NAMES = ROOT / 'data/names.json'
NAME_KINDS = ('team', 'treasury', 'exchange', 'bridge', 'partner', 'other')
_LETTER = 'A-Za-zÀ-ÖØ-öø-ɏ'
NAME_PATTERN = re.compile(f"^[{_LETTER}0-9][{_LETTER}0-9 .&'-]*$")
RESERVED_NAMES = frozenset((
    'account', 'accounts', 'address', 'block', 'blocks', 'burn', 'contract', 'contracts', 'explorer', 'fee', 'fees',
    'from', 'home', 'liquidity pool', 'mainnet', 'mainnet beta', 'me', 'mint', 'named by xeris', 'names', 'native', 'network', 'none', 'overview', 'pool', 'pools',
    'produced by', 'program', 'reward', 'rewards', 'search', 'stake', 'staking', 'system', 'system program', 'testnet', 'this wallet', 'to', 'token', 'tokens',
    'transaction', 'transactions', 'unknown', 'validator', 'validators', 'wallet', 'wallets', 'watchlist', 'wxrs', 'xeris', 'xeris explorer', 'xrs', 'xusdc', 'you', 'your wallet'))
RESERVED_WORDS = frozenset(('block', 'blocks', 'contract', 'contracts', 'pool', 'pools', 'program', 'programs', 'system', 'token', 'tokens',
    'transaction', 'transactions', 'validator', 'validators'))
BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'


def check_names(text):
    """Returns the normalised directory, or raises ValueError saying what is wrong and where."""
    import unicodedata

    def unique(pairs):
        keys = [key for key, _ in pairs]
        if len(set(keys)) != len(keys):
            raise ValueError(f'a key appears twice in one object: {sorted(k for k in set(keys) if keys.count(k) > 1)}')
        return dict(pairs)
    try:
        document = json.loads(text, object_pairs_hook=unique)
    except json.JSONDecodeError as error:
        raise ValueError(f'not valid JSON ({error})') from None
    if not isinstance(document, dict) or set(document) != {'version', 'names'}:
        raise ValueError('the file must be {"version": 1, "names": [...]} with nothing else at the top')
    if document['version'] != 1 or isinstance(document['version'], bool):
        raise ValueError('"version" must be 1')
    if not isinstance(document['names'], list):
        raise ValueError('"names" must be a list')
    if len(document['names']) > 2000:
        raise ValueError(f'{len(document["names"])} entries; at most 2,000 are allowed')
    spaced = lambda value: re.sub(' +', ' ', unicodedata.normalize('NFC', value)).strip()
    names, seen_addresses, seen_names = [], {}, {}
    for number, entry in enumerate(document['names'], 1):
        where = f'entry {number}'
        if not isinstance(entry, dict):
            raise ValueError(f'{where}: must be an object with "address", "name" and "kind"')
        unknown = sorted(set(entry) - {'address', 'name', 'kind', 'note'})
        if unknown:
            raise ValueError(f'{where}: unknown key {", ".join(map(repr, unknown))}; the keys are address, name, kind and note')
        address = entry.get('address')
        valid = isinstance(address, str) and 32 <= len(address) <= 44 and all(c in BASE58 for c in address)
        if valid:
            number_value = 0
            for c in address:
                number_value = number_value * 58 + BASE58.index(c)
            valid = len(address) - len(address.lstrip('1')) + (number_value.bit_length() + 7) // 8 == 32
        if not valid:
            raise ValueError(f'{where}: "address" must be a Xeris address (32 bytes written in base58), got {address!r}')
        where = f'entry {number} ({address})'
        if address == '1' * 32:
            raise ValueError(f'{where}: this is the system program, which the explorer already names')
        if address in seen_addresses:
            raise ValueError(f'{where}: the same address is already entry {seen_addresses[address]}')
        seen_addresses[address] = number
        name = entry.get('name')
        if not isinstance(name, str) or not spaced(name):
            raise ValueError(f'{where}: "name" is missing')
        name = spaced(name)
        if len(name) > 32:
            raise ValueError(f'{where}: the name {name!r} is {len(name)} characters; at most 32 are allowed')
        if not NAME_PATTERN.match(name) or not re.search(f'[{_LETTER}]', name):
            raise ValueError(f'{where}: the name {name!r} may hold only letters, digits, spaces and . & \' - and must start with a letter or digit')
        words = re.findall(f'[{_LETTER}0-9]+', name.lower())
        if ' '.join(words) in RESERVED_NAMES or RESERVED_WORDS.intersection(words):
            raise ValueError(f'{where}: the name {name!r} could be mistaken for the explorer\'s own words or for another kind of record')
        if name.lower() in seen_names:
            raise ValueError(f'{where}: the name {name!r} is already used by entry {seen_names[name.lower()]}')
        seen_names[name.lower()] = number
        if entry.get('kind') not in NAME_KINDS:
            raise ValueError(f'{where}: "kind" must be one of {", ".join(NAME_KINDS)}, got {entry.get("kind")!r}')
        clean = {'address': address, 'name': name, 'kind': entry['kind']}
        if 'note' in entry:
            note = entry['note']
            if not isinstance(note, str):
                raise ValueError(f'{where}: "note" must be text')
            note = spaced(note)
            if any(unicodedata.category(c).startswith('C') for c in note):
                raise ValueError(f'{where}: the note holds a line break, tab or hidden character')
            if len(note) > 160:
                raise ValueError(f'{where}: the note is {len(note)} characters; at most 160 are allowed')
            if note:
                clean['note'] = note
        names.append(clean)
    return {'version': 1, 'names': names}


def publish_names(out, source=NAMES):
    """Checks the names directory and publishes it as /names.json; no file, no names."""
    source = Path(source)
    if not source.exists():
        return
    try:
        directory = check_names(source.read_text(encoding='utf-8'))
    except (ValueError, UnicodeDecodeError) as error:
        raise SystemExit(f'Build stopped: {source.name} has a problem: {error}') from None
    out.write_text('names.json', json.dumps(directory, ensure_ascii=False, separators=(',', ':')) + '\n')



# The Xeris list: data/verified-tokens.json, edited by hand, lists the network's own tokens
# and the project tokens the owner has checked, and the token IDs whose names the site hides.
# A file that breaks a rule stops the build. src/verified-tokens.mjs drops the same bad lines
# again in the page; its fixed words, limits and network tokens are read from that module here,
# so the two cannot drift apart.
VERIFIED = ROOT / 'data/verified-tokens.json'
VERIFIED_MODULE = ROOT / 'src/verified-tokens.mjs'
CURRENCIES_MODULE = ROOT / 'src/currencies.mjs'
FOLD_RULES = ROOT / 'services/history-index/token_fold.json'
# The line of the published module the checked list replaces (it occurs exactly once).
OWNER_LIST_LINE = 'const OWNER_LIST = null; // owner-list'
TOKEN_ID = re.compile(r'[A-Za-z0-9_-]{1,128}')
NETWORK_TOKEN_IDS = ('xeris_usdc', 'xrs_native')
# The module's web-address rule, as written there: WEB_ADDRESS_RULE, tested on webForm(text), which is
# shownText(text), then NFKC, then the other spellings of a dot (WEB_DOTS) read as '.' and of a colon (WEB_COLONS)
# as ':'. The second form of the rule is an address under one of a fixed list of top-level domains in other
# scripts (WEB_TLDS); Python's [^\W_] is JavaScript's [\p{L}\p{N}] there. The build refuses
# exactly what it matches; if any of these lines of the module changes, the build stops until the copies
# below are changed to match it again.
WEB_TLDS = 'рф|рус|онлайн|сайт|орг|ком|укр|бел|срб|қаз|中国|中國|公司|网络|网址|在线|みんな|コム|닷컴|भारत'
WEB_ADDRESS_JS = (r'/:\/\/|\bwww\.|[\p{L}\p{N}-]\.(?:[a-z]{2,24})(?:[/:?#]|\b)|[\p{L}\p{N}-]\.(?:'
                  + WEB_TLDS + r')(?![\p{L}\p{N}])/iu')
WEB_DOTS_JS = r'/\u3002| ?[[({] *(?:\.|dot) *[\])}] ?/giu'
WEB_COLONS_JS = r'/ ?[[({] *: *[\])}] ?/gu'
BLANKS_JS = r"'\u2800\u{1d159}\u{16fe4}'"
# The same rule in Python's terms. JavaScript's \b (with the i and u flags) knows only A-Z, a-z,
# 0-9, _ and the two letters that fold to s and k (U+017F, U+212A); [\p{L}\p{N}-] is a letter or
# digit of any script, or -; [a-z] under i and u matches A-Z, a-z and those same two letters.
# Python's re.I would also let [A-Z] and [a-z] take the dotted and dotless i (U+0130, U+0131),
# so the word letters are matched case for case and those two are kept out of [a-z].
_JS_WORD = '(?-i:[A-Za-z0-9_\u017f\u212a])'
_JS_EDGE = f'(?:(?<={_JS_WORD})(?!{_JS_WORD})|(?<!{_JS_WORD})(?={_JS_WORD}))'
WEB_ADDRESS = re.compile(
    f'://|{_JS_EDGE}www\\.|(?:[^\\W_]|-)\\.(?:(?!(?-i:[\u0130\u0131]))[a-z]){{2,24}}(?:[/:?#]|{_JS_EDGE})'
    f'|(?:[^\\W_]|-)\\.(?:{WEB_TLDS})(?![^\\W_])', re.I)
WEB_DOTS = re.compile('\u3002| ?[\\[({] *(?:\\.|dot) *[\\])}] ?', re.I)
WEB_COLONS = re.compile(' ?[\\[({] *: *[\\])}] ?')
# The module's shownText removes control characters (category C), Unicode's default-ignorable code points
# (JavaScript's \p{Default_Ignorable_Code_Point}, written out here; a test holds the two equal on every code
# point) and BLANKS, after making line breaks, tabs and other spaces one space.
DEFAULT_IGNORABLE = re.compile('[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e'
                               '\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufff8\U0001bca0-\U0001bca3'
                               '\U0001d173-\U0001d17a\U000e0000-\U000e0fff]')
BLANKS = '\u2800\U0001d159\U00016fe4'
# The module's JOINERS: kept right after a kept character other than a space ("❤️", "👨‍👩‍👧").
JOINERS = '\ufe0e\ufe0f\u200c\u200d'
JOINERS_JS = r"'\ufe0e\ufe0f\u200c\u200d'"


def draws_nothing(c):
    """True for a character that draws as nothing on its own (the module's DRAWS_NOTHING)."""
    import unicodedata
    return unicodedata.category(c).startswith('C') or DEFAULT_IGNORABLE.match(c) is not None or c in BLANKS


def without_hidden(text):
    """The module's withoutHidden: the text without what draws as nothing, keeping JOINERS after a kept character."""
    out = ''
    for c in text:
        if not draws_nothing(c) or (c in JOINERS and out != '' and not is_space(out[-1])):
            out += c
    return out


def is_space(c):
    """The module's SPACE: a line break, tab or space of any kind."""
    import unicodedata
    return c in '\t\n\v\f\r\x85' or unicodedata.category(c) in ('Zs', 'Zl', 'Zp')


def shown_text(text):
    """The module's shownText: chain text as it may be shown, '' when nothing visible is left."""
    if not isinstance(text, str):
        return ''
    text = ''.join(' ' if is_space(c) else c for c in text)
    return re.sub(' {2,}', ' ', without_hidden(text)).strip(' ')


def has_web_address(text):
    """The module's hasWebAddress (WEB_ADDRESS.test): the rule tested on the text's web form."""
    import unicodedata
    if not isinstance(text, str):
        return False
    return WEB_ADDRESS.search(WEB_COLONS.sub(':', WEB_DOTS.sub('.', unicodedata.normalize('NFKC', shown_text(text))))) is not None


def verified_rules(module_text):
    """The fixed words, limits and network tokens of src/verified-tokens.mjs, read from its text."""
    def words(name):
        found = re.search(rf'^export const {name} = Object\.freeze\(\[([^\]]*)\]\);', module_text, re.M)
        if not found:
            raise ValueError(f'src/verified-tokens.mjs no longer has {name} in the form the build reads')
        return tuple(re.findall(r"'([^']*)'", found.group(1)))
    web = re.search(r'^export const WEB_ADDRESS_RULE = (.+);$', module_text, re.M)
    dots = re.search(r'^const WEB_DOTS = (.+);$', module_text, re.M)
    colons = re.search(r'^const WEB_COLONS = (.+);$', module_text, re.M)
    form = "export const webForm = text => shownText(text).normalize('NFKC').replace(WEB_DOTS, '.').replace(WEB_COLONS, ':');"
    test = 'export const WEB_ADDRESS = Object.freeze({test: hasWebAddress});'
    if (not web or web.group(1) != WEB_ADDRESS_JS or not dots or dots.group(1) != WEB_DOTS_JS
            or not colons or colons.group(1) != WEB_COLONS_JS
            or form not in module_text or test not in module_text):
        raise ValueError('the web-address rule in src/verified-tokens.mjs changed; change WEB_ADDRESS in build.py to refuse exactly the same')
    blanks = re.search(r'^const BLANKS = (.+);$', module_text, re.M)
    joiners = re.search(r'^const JOINERS = (.+);$', module_text, re.M)
    if not blanks or blanks.group(1) != BLANKS_JS or not joiners or joiners.group(1) != JOINERS_JS:
        raise ValueError('the blank characters in src/verified-tokens.mjs changed; change BLANKS and JOINERS in build.py to match')
    limits = re.search(r'^const MAX_LISTED = (\d+), MAX_HIDDEN = (\d+), MAX_NOTE = (\d+);$', module_text, re.M)
    authority = re.search(r"^const AUTHORITY = Object\.freeze\(\{mainnet: '([^']+)',\s*testnet: '([^']+)'\}\);", module_text, re.M)
    entries = re.findall(r"^\s*\{(token_id: '[^']+', kind: 'network', [^}]*)\},?$", module_text, re.M)
    if not limits or not authority or len(entries) != len(NETWORK_TOKEN_IDS):
        raise ValueError('src/verified-tokens.mjs no longer has its limits or network tokens in the form the build reads')
    network_tokens = {}
    for network, wallet in (('mainnet', authority.group(1)), ('testnet', authority.group(2))):
        network_tokens[network] = []
        for entry in entries:
            fields = {}
            for key, value in re.findall(r"(\w+): ('[^']*'|\d+|AUTHORITY\[network\])", entry):
                fields[key] = wallet if value == 'AUTHORITY[network]' else value[1:-1] if value.startswith("'") else int(value)
            network_tokens[network].append(fields)
    # MONEY_WORDS: the codes of src/currencies.mjs and the module's own letter signs.
    money = re.search(r"^const MONEY_WORDS = new Set\(\[\.\.\.CURRENCY_CODES((?:, '[A-Z]+')*)\]\);$", module_text, re.M)
    money_test = ("const readsAsMoney = value => {\n  const text = shownText(value).normalize('NFKC'), "
                  "letters = text.replace(/[^\\p{L}\\p{N}]/gu, '').toUpperCase();\n  return MONEY_WORDS.has(letters) || "
                  "(/\\p{Sc}/u.test(text) && (/^\\p{N}*$/u.test(letters) || /\\p{Sc}$/u.test(text)));\n};")
    codes = re.findall(r"\b(?:fiat|crypto)\('([A-Z]{3})'", CURRENCIES_MODULE.read_text(encoding='utf-8'))
    if not money or money_test not in module_text or not codes:
        raise ValueError('the money words of src/verified-tokens.mjs changed; change readsAsMoney in build.py to match')
    # The mark words, and how the module looks for them: in either copy fold, also where a fold pair joins the letter
    # in front ("Dev verified" folds to "dewerified").
    marks = ("const MARK_FOLDED = MARK_WORDS.map(fold).flatMap(word => [word,\n"
             "  ...FOLD_MAP.sequences.filter(([from]) => from[1] === word[0]).map(([, to]) => to + word.slice(1))]);")
    marks_test = 'const usesMarkWords = value => copyFolds(value).some(folded => MARK_FOLDED.some(word => folded.includes(word)));'
    if marks not in module_text or marks_test not in module_text:
        raise ValueError('the mark words of src/verified-tokens.mjs changed; change the mark-word rule in build.py to match')
    return {'reserved': words('RESERVED'), 'name_edges': words('NAME_EDGE_WORDS'), 'name_prefixes': words('NAME_PREFIXES'),
            'mark_words': words('MARK_WORDS'),
            'max_listed': int(limits.group(1)), 'max_hidden': int(limits.group(2)), 'max_note': int(limits.group(3)),
            'network_tokens': network_tokens, 'money_words': frozenset(codes) | frozenset(re.findall(r"'([A-Z]+)'", money.group(1)))}


def reads_as_money(value, money_words):
    """The module's readsAsMoney: letters and digits that are a currency code or a letter sign, or a money sign with
    nothing but digits besides it, or at the end."""
    import unicodedata
    text = unicodedata.normalize('NFKC', shown_text(value))
    letters = ''.join(c for c in text if unicodedata.category(c)[0] in 'LN').upper()
    signs = [c for c in text if unicodedata.category(c) == 'Sc']
    return letters in money_words or bool(signs) and (all(unicodedata.category(c)[0] == 'N' for c in letters)
                                                      or unicodedata.category(text[-1]) == 'Sc')


def token_fold(text, rules=None):
    """The comparison form of a name or symbol, by the steps in services/history-index/token_fold.json."""
    import unicodedata
    rules = rules or json.loads(FOLD_RULES.read_text(encoding='utf-8'))
    if not isinstance(text, str):
        return ''
    text = unicodedata.normalize('NFKC', text).lower()
    text = ''.join(c for c in unicodedata.normalize('NFD', text) if not unicodedata.category(c).startswith('M'))
    text = ''.join(rules['single'].get(c, c) for c in text)
    text = ''.join(c for c in text if unicodedata.category(c)[0] in 'LN')
    for old, new in rules['sequences']:
        text = text.replace(old, new)
    return text


def is_wallet_address(text):
    """True for 32 bytes written in base58."""
    if not (isinstance(text, str) and 32 <= len(text) <= 44 and all(c in BASE58 for c in text)):
        return False
    number = 0
    for c in text:
        number = number * 58 + BASE58.index(c)
    return len(text) - len(text.lstrip('1')) + (number.bit_length() + 7) // 8 == 32


def check_verified_tokens(text, module_text=None, today=None):
    """Returns the checked Xeris list, or raises ValueError saying what is wrong and where."""
    import datetime
    import unicodedata
    rules = verified_rules(module_text if module_text is not None else VERIFIED_MODULE.read_text(encoding='utf-8'))
    fold_rules = json.loads(FOLD_RULES.read_text(encoding='utf-8'))
    fold = lambda value: token_fold(value, fold_rules)
    reserved = [fold(word) for word in rules['reserved']]
    name_edges = [fold(word) for word in rules['name_edges']]
    name_prefixes = [fold(word) for word in rules['name_prefixes']]
    # As the module's MARK_FOLDED: each mark word folded, and for each fold pair whose second letter is the word's
    # first, the form the pair leaves when the letter in front joins it.
    mark_forms = [form for word in map(fold, rules['mark_words']) for form in
                  [word] + [to + word[1:] for source, to in fold_rules['sequences'] if source[1] == word[0]]]
    today = today or datetime.datetime.now(datetime.timezone.utc).date()
    size = len(text.encode('utf-8'))
    if size > 64 * 1024:
        raise ValueError(f'the file is {size:,} bytes; at most 65,536 are allowed')

    def unique(pairs):
        keys = [key for key, _ in pairs]
        if len(set(keys)) != len(keys):
            raise ValueError(f'a key appears twice in one object: {sorted(k for k in set(keys) if keys.count(k) > 1)}')
        return dict(pairs)
    try:
        document = json.loads(text, object_pairs_hook=unique)
    except json.JSONDecodeError as error:
        raise ValueError(f'not valid JSON ({error})') from None
    if not isinstance(document, dict) or set(document) != {'version', 'networks', 'hidden'}:
        raise ValueError('the file must be {"version": 1, "networks": {...}, "hidden": {...}} with nothing else at the top')
    if document['version'] != 1 or isinstance(document['version'], bool):
        raise ValueError('"version" must be 1')
    for part in ('networks', 'hidden'):
        if not isinstance(document[part], dict):
            raise ValueError(f'"{part}" must be an object with a list for mainnet and one for testnet')
        for network in document[part]:
            if network not in ('mainnet', 'testnet'):
                raise ValueError(f'"{part}" names the network {network!r}; the networks are mainnet and testnet')
        for network in ('mainnet', 'testnet'):
            if not isinstance(document[part].get(network), list):
                raise ValueError(f'"{part}" must have a list for {network}')

    def check_date(value, where):
        day = None
        if isinstance(value, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
            try:
                day = datetime.date.fromisoformat(value)
            except ValueError:
                pass
        if day is None:
            raise ValueError(f'{where}: "added" must be a date written like 2026-12-01, got {value!r}')
        # The build runs by UTC, but the owner writes the date of their own day, which east of UTC is a day
        # ahead for part of every day; so a date one day after the build's UTC day is accepted too.
        if day > today + datetime.timedelta(days=1):
            raise ValueError(f'{where}: "added" is {value}, which is after today')

    def check_words(value, label, low, high, where):
        if not isinstance(value, str):
            raise ValueError(f'{where}: "{label}" must be text')
        if without_hidden(value) != value:
            raise ValueError(f'{where}: the {label} {value!r} holds a line break, tab or hidden character')
        if value != value.strip() or re.search(r'\s\s', value):
            raise ValueError(f'{where}: the {label} {value!r} has a space at one end or two spaces together')
        if has_web_address(value):
            raise ValueError(f'{where}: the {label} {value!r} looks like a web address')
        if not low <= len(value) <= high:
            raise ValueError(f'{where}: the {label} {value!r} is {len(value)} characters; it must be {low} to {high}')

    # As the module's copyFolds: the fold, and the fold with '$' read as 's' ("xU$DC" copies xUSDC).
    def copy_folds(value):
        return {fold(value), fold(unicodedata.normalize('NFKC', value).replace('$', 's'))}

    def copies_symbol(value):
        return any(folded == word or folded.startswith(word) or folded.endswith(word) for folded in copy_folds(value) for word in reserved)

    def uses_mark_words(value):
        return any(form in folded for folded in copy_folds(value) for form in mark_forms)

    def copies_name(value):
        return any(folded in reserved or any(folded.startswith(word) or folded.endswith(word) for word in name_edges)
                   or any(folded.startswith(word) for word in name_prefixes) for folded in copy_folds(value))

    keys = {'token_id', 'kind', 'symbol', 'name', 'decimals', 'mint_authority', 'added'}
    for network in ('mainnet', 'testnet'):
        entries, hidden = document['networks'][network], document['hidden'][network]
        if len(entries) > rules['max_listed']:
            raise ValueError(f'{network} lists {len(entries)} tokens; at most {rules["max_listed"]:,} are allowed')
        if len(hidden) > rules['max_hidden']:
            raise ValueError(f'{network} hides {len(hidden)} tokens; at most {rules["max_hidden"]:,} are allowed')
        seen, symbols, names, network_entries = {}, {}, {}, []
        for number, entry in enumerate(entries, 1):
            where = f'{network} entry {number}'
            if not isinstance(entry, dict):
                raise ValueError(f'{where}: must be an object with {", ".join(sorted(keys))}')
            unknown = sorted(set(entry) - keys - {'note'})
            if unknown:
                raise ValueError(f'{where}: unknown key {", ".join(map(repr, unknown))}; the keys are {", ".join(sorted(keys))} and note')
            missing = sorted(keys - set(entry))
            if missing:
                raise ValueError(f'{where}: {", ".join(map(repr, missing))} is missing')
            token_id = entry['token_id']
            if not isinstance(token_id, str) or not TOKEN_ID.fullmatch(token_id):
                raise ValueError(f'{where}: "token_id" must be 1 to 128 letters, digits, _ or -, got {token_id!r}')
            where = f'{network} entry {number} ({token_id})'
            if token_id in seen:
                raise ValueError(f'{where}: the same token ID is already {network} entry {seen[token_id]}')
            seen[token_id] = number
            if entry['kind'] not in ('network', 'checked'):
                raise ValueError(f'{where}: "kind" must be "network" or "checked", got {entry["kind"]!r}')
            check_words(entry['symbol'], 'symbol', 1, 20, where)
            check_words(entry['name'], 'name', 1, 64, where)
            decimals = entry['decimals']
            if not isinstance(decimals, int) or isinstance(decimals, bool) or not 0 <= decimals <= 18:
                raise ValueError(f'{where}: "decimals" must be a whole number from 0 to 18, got {decimals!r}')
            authority = entry['mint_authority']
            shaped = isinstance(authority, str) and TOKEN_ID.fullmatch(authority)
            wallet_like = shaped and 32 <= len(authority) <= 44 and all(c in BASE58 for c in authority)
            if not (is_wallet_address(authority) or (shaped and not wallet_like)):
                raise ValueError(f'{where}: "mint_authority" must be a wallet address (32 bytes in base58) or a contract ID, got {authority!r}')
            check_date(entry['added'], where)
            if 'note' in entry:
                check_words(entry['note'], 'note', 1, rules['max_note'], where)
            symbol, name = fold(entry['symbol']), fold(entry['name'])
            if symbol in symbols:
                raise ValueError(f'{where}: the symbol {entry["symbol"]!r} reads the same as the symbol of {network} entry {symbols[symbol]}')
            if name in names:
                raise ValueError(f'{where}: the name {entry["name"]!r} reads the same as the name of {network} entry {names[name]}')
            symbols[symbol], names[name] = number, number
            if entry['kind'] == 'network':
                if token_id not in NETWORK_TOKEN_IDS:
                    raise ValueError(f'{where}: only xeris_usdc and xrs_native are the network\'s own tokens; a project token is "checked"')
                network_entries.append(entry)
                continue
            if token_id in NETWORK_TOKEN_IDS:
                raise ValueError(f'{where}: this is a network token, so its "kind" must be "network"')
            if reads_as_money(entry['symbol'], rules['money_words']):
                raise ValueError(f'{where}: the symbol {entry["symbol"]!r} reads as money (a currency code or a sign such as $); '
                                 'a token on the Xeris list is named without its ID, so its symbol may not')
            if copies_symbol(entry['symbol']):
                raise ValueError(f'{where}: the symbol {entry["symbol"]!r} would make it a copy of a network token (a word kept for them)')
            if copies_name(entry['name']):
                raise ValueError(f'{where}: the name {entry["name"]!r} would make it a copy of a network token (a word kept for them)')
            for label in ('symbol', 'name'):
                if uses_mark_words(entry[label]):
                    raise ValueError(f'{where}: the {label} {entry[label]!r} uses the words of a Xeris mark ("Checked by Xeris", '
                                     '"Made by the Xeris network", ...); a token on the list may not')
        expected = rules['network_tokens'][network]
        if sorted(network_entries, key=lambda e: e['token_id']) != sorted(expected, key=lambda e: e['token_id']):
            raise ValueError(f'the "network" entries of {network} must be exactly the network\'s own tokens as src/verified-tokens.mjs '
                             f'writes them (NETWORK_TOKENS): {json.dumps(expected)}')
        hidden_seen = {}
        for number, entry in enumerate(hidden, 1):
            where = f'{network} hidden entry {number}'
            if not isinstance(entry, dict) or set(entry) != {'token_id', 'added'}:
                raise ValueError(f'{where}: must be {{"token_id": ..., "added": ...}} with nothing else')
            token_id = entry['token_id']
            if not isinstance(token_id, str) or not TOKEN_ID.fullmatch(token_id):
                raise ValueError(f'{where}: "token_id" must be 1 to 128 letters, digits, _ or -, got {token_id!r}')
            where = f'{network} hidden entry {number} ({token_id})'
            if token_id in seen:
                raise ValueError(f'{where}: this token is on the Xeris list ({network} entry {seen[token_id]}), so it cannot be hidden')
            if token_id in hidden_seen:
                raise ValueError(f'{where}: the same token ID is already {network} hidden entry {hidden_seen[token_id]}')
            hidden_seen[token_id] = number
            check_date(entry['added'], where)
    return document


def publish_verified_tokens(out, source=VERIFIED):
    """Checks the Xeris list, publishes it as /verified-tokens.json and writes it into the
    published verified-tokens.mjs. No file: the module keeps only the network's own tokens."""
    source = Path(source)
    module = VERIFIED_MODULE.read_text(encoding='utf-8')
    if module.count(f'\n{OWNER_LIST_LINE}\n') != 1:
        raise SystemExit(f'Build stopped: src/verified-tokens.mjs must hold the line "{OWNER_LIST_LINE}" exactly once')
    if not source.exists():
        return
    try:
        document = check_verified_tokens(source.read_text(encoding='utf-8'), module)
    except (ValueError, UnicodeDecodeError) as error:
        raise SystemExit(f'Build stopped: {source.name} has a problem: {error}') from None
    compact = json.dumps(document, ensure_ascii=True, separators=(',', ':'))
    out.write_text('verified-tokens.json', compact + '\n')
    out.write_text('verified-tokens.mjs', module.replace(f'\n{OWNER_LIST_LINE}\n', f'\nconst OWNER_LIST = {compact}; // owner-list\n'))


def build(dist=DIST, names=NAMES, verified=VERIFIED):
    default_network = re.search(r"export const DEFAULT_NETWORK = '(mainnet|testnet)';", (ROOT / 'src/network.mjs').read_text()).group(1)
    # The site's public address is set once, in src/link-preview.mjs; link previews need it absolute.
    site_origin = re.search(r"export const SITE_ORIGIN = '(https://[a-z0-9.-]+)';", (ROOT / 'src/link-preview.mjs').read_text()).group(1)
    dist = Path(dist)
    if dist.resolve() == ROOT.resolve():
        raise ValueError('The build output must be separate from the source directory')
    owned = previous_files(dist)
    dist.mkdir(parents=True, exist_ok=True)
    # Older hosting workspaces can retain a copied deployment config in dist/.
    # Only the source-root config controls deployment; it is never a site asset.
    (dist / 'netlify.toml').unlink(missing_ok=True)
    out = Output(dist)
    out.copy(ROOT / 'static/usdc.png', 'logos/usdc.png')
    for logo in sorted((VENDOR / 'logos').rglob('*')):
        if logo.is_file():
            out.copy(logo, Path('logos') / logo.relative_to(VENDOR / 'logos'))
    out.copy(VENDOR / 'favicon.ico', 'favicon.ico')
    # The picture a shared link shows (drawn by scripts/build-og-card.mjs), and a robots.txt
    # that lets every crawler read every page.
    out.copy(ROOT / 'static/og.png', 'og.png')
    out.write_text('robots.txt', 'User-agent: *\nAllow: /\n')
    # The two typefaces are served from this site (static/fonts), so a visit asks no other company for them.
    for font in sorted((ROOT / 'static/fonts').iterdir()):
        if font.is_file():
            out.copy(font, Path('fonts') / font.name)
    out.copy(VENDOR / 'assets/index-bamvo4ap.css', 'assets/explorer-ui.css')
    for filename in ('bootstrap.mjs', 'explorer.css') + CORE_MODULES:
        out.copy(ROOT / 'src' / filename, filename)
    optional = [name for name in OPTIONAL_MODULES if (ROOT / 'src' / name).exists()]
    for filename in optional + [name for name in PAGE_MODULES if (ROOT / 'src' / name).exists()]:
        out.copy(ROOT / 'src' / filename, filename)
    out.write_text('startup-guard.js', STARTUP_GUARD)
    publish_names(out, names)
    publish_verified_tokens(out, verified)
    # Translation catalogs are published; the English source list is a build input only.
    if (ROOT / 'locales').is_dir():
        for catalog in sorted((ROOT / 'locales').glob('*.json')):
            if catalog.name != 'source.json':
                out.copy(catalog, Path('locales') / catalog.name)
    # Maintained component styles live in src/styles and are concatenated in name
    # order: tokens first, so both themes read one palette.
    styles = sorted((ROOT / 'src/styles').glob('*.css'))
    out.write_text('experience.css', '\n'.join(path.read_text() for path in styles))
    # The theme is decided before first paint by a render-blocking same-origin script
    # (the site's CSP allows no inline script).
    theme_core = ROOT / 'src/theme-core.js'
    if theme_core.exists():
        out.copy(theme_core, 'theme-core.js')
    original = (VENDOR / 'assets/index-xu2oldtt.js').read_text()
    start, end = original.index(',vc=new Map;'), original.index('function hs(e)')
    aliases = {'stats': 'sf', 'blocks': 'eg', 'block': 'tn', 'transactions': 'of',
        'transaction': 'tg', 'account': 'ng', 'accountTransactions': 'yc', 'validators': 'cf',
        'search': 'rg', 'balances': 'uf', 'tokens': 'Ur', 'token': 'lg', 'holders': 'sg',
        'contracts': 'ag', 'contract': 'og', 'quote': 'ig', 'pools': 'cg'}
    adapter = ';const{' + ','.join(f'{key}:{value}' for key, value in aliases.items()) + '}=window.XerisExplorerAPI;'
    adapter += 'function q(e){return e?typeof e==="string"?e:Array.from(e).map(t=>t.toString(16).padStart(2,"0")).join(""):""}'
    code = original[:start] + adapter + original[end:]
    changes = [
        ('/logos/LogoDark.png', '/logos/logodark.png'),
        ('label:"TXS (Last 50)"', 'label:"TXS (10 Blocks)"'),
        ('placeholder:"Search..."', '"aria-label":"Search blocks, transactions or accounts",placeholder:"Search..."'),
        ('className:"md:hidden text-text-dim hover:text-white p-1",onClick:()=>n(!t)',
         '"aria-label":t?"Close navigation menu":"Open navigation menu","aria-expanded":t,className:"md:hidden text-text-dim hover:text-white p-1",onClick:()=>n(!t)'),
        ('value:(l==null?void 0:l.num_validators)||0', 'value:(l==null?void 0:l.num_validators)??"—"'),
        ('label:"Total Supply",value:l!=null&&l.total_supply?`${(l.total_supply/1e18).toFixed(1)}B`:"..."',
         'label:"Total Staked",value:l!=null&&l.total_staked?window.XerisExplorerFormat(l.total_staked,9,0)+" XRS":"—"}),a.jsx(er,{icon:a.jsx(xc,{size:20}),label:"XRS Market Cap",value:l!=null&&l.market_cap_quote_raw?window.XerisExplorerUSD(l.market_cap_quote_raw,l.market_cap_quote_decimals):"—",color:"text-brand-vibrant"'),
        ('children:"Success Rate"', 'children:"Recorded TXS"'),
        ('children:[h.toFixed(2),"%"]', 'children:(l==null?void 0:l.total_transactions)??"—"'),
        ('children:"Avg Fee"', 'children:"Accounts"'),
        ('children:[(c/1e9).toFixed(4)," XRS"]', 'children:(l==null?void 0:l.total_accounts)??"—"'),
        ('children:"STABLE"', 'children:"OBSERVED"'),
        ('label:"Circulating",value:l!=null&&l.circulating_supply?`${(l.circulating_supply/1e15).toFixed(1)}M`:"..."',
         'label:window.XerisExplorerAPI.network==="testnet"?"Accounts":"Circulating",value:window.XerisExplorerAPI.network==="testnet"?((l==null?void 0:l.total_accounts)??"—"):l!=null&&l.circulating_supply?`${(l.circulating_supply/1e15).toFixed(1)}M`:"—"'),
        ('const C=setInterval(b,3e4)', 'const C=setInterval(b,window.XerisExplorerAPI.network==="mainnet"?10000:30000)'),
        ('children:"Full Ledger"', 'children:"Recent transactions"'),
        ('children:"Total Transactions"', 'children:"Indexed Transactions"'),
        ('children:"Complete list of addresses with valid Xeriscoin balances on the L1 mainnet."',
         'children:"Largest available native XRS balances on the selected network. The endpoint may limit the returned list."'),
        ('uf().then(g=>{t(g),r(!1)}).catch(g=>console.error(g))', 'uf().then(g=>{t(g),r(!1)}).catch(g=>{console.error(g),r(!1)})'),
        ('const f=o.key==="address"?g:y,p=o.key==="address"?S:d;', 'const f=o.key==="address"?g:BigInt(y),p=o.key==="address"?S:BigInt(d);'),
        ('a.jsxs("th",{className:"data-table-header text-right cursor-pointer hover:text-white transition-colors",onClick:()=>h("balance"),children:["Percentage ",a.jsx(w,{column:"balance"})]})', 'null'),
        ('a.jsx("td",{className:"py-4 text-right",children:a.jsxs("div",{className:"flex items-center justify-end gap-3 text-xs text-text-dim",children:[a.jsx("div",{className:"w-20 h-1 bg-brand-deep rounded-full overflow-hidden",children:a.jsx("div",{className:"h-full bg-brand-blue shadow-[0_0_8px_rgba(0,25,165,0.8)]",style:{width:`${Math.min(100,y/c*100*50)}%`}})}),(y/c*100).toFixed(4),"%"]})})', 'null'),
        ('Ur().then(g=>{const y=g==null?void 0:g.find(S=>S.token_id==="xrs_native"||S.id==="xrs_native");y&&u(parseInt(y.max_supply||y.supply))}).catch(console.error)', 'void 0'),
        ('children:l?l.toLocaleString(void 0,{maximumFractionDigits:0})+" XRS":"..."',
         'children:e!=null&&e.circulating_supply?window.XerisExplorerFormat(e.circulating_supply,9,0)+" XRS":"—"'),
        ('children:e!=null&&e.total_supply?(e.total_supply/1e9).toLocaleString(void 0,{maximumFractionDigits:0})+" XRS":"..."',
         'children:e!=null&&e.total_supply?window.XerisExplorerFormat(e.total_supply,9,0)+" XRS":"—"'),
        ('label:"Regional Nodes"', 'label:"Listed Validators"'),
        ('label:"L1 Consensus",value:"Hardware-Secured"', 'label:"View",value:"Read-only explorer"'),
        ('value:`${(e==null?void 0:e.avg_block_time_ms)||400}ms`', 'value:e!=null&&e.avg_block_time_ms?`${e.avg_block_time_ms}ms`:"—"'),
        ('label:"Network Load",value:"Optimal"', 'label:"Data",value:"Selected network"'),
        ('children:"Global Triple Consensus Nodes"', 'children:"Validator identities reported by the selected network"'),
        ('children:w(t.max_supply||t.supply)', 'children:t.current_supply!=null?window.XerisExplorerFormat(t.current_supply,x,x):"—"'),
        ('a.jsx(fv,{contract:t,tokenA:((Y=t.params)==null?void 0:Y.token_a)||((Z=t.state)==null?void 0:Z.token_a),tokenB:((Re=t.params)==null?void 0:Re.token_b)||((Ke=t.state)==null?void 0:Ke.token_b)})',
         'a.jsx("p",{className:"text-text-dim text-sm mt-4",children:"Pool reserves are reported in raw token units. This explorer is read-only."})'),
    ]
    for before, after in changes:
        count = code.count(before)
        if count != 1:
            raise RuntimeError(f'Expected one vendor patch match, found {count}: {before}')
        code = code.replace(before, after)
    # Analytics was a one-shot view using wrapped maximum supply as circulating.
    analytics_before = 'sf().then(t).catch(console.error),cf().then(r).catch(console.error),Ur().then(o=>{const i=o==null?void 0:o.find(c=>c.token_id==="xrs_native"||c.id==="xrs_native");i&&s(parseInt(i.max_supply||i.supply)/Math.pow(10,i.decimals||9))}).catch(console.error)'
    analytics_after = 'const update=()=>sf().then(t).catch(()=>t(null));update();cf().then(r).catch(console.error);const refresh=setInterval(update,10000),expiry=setInterval(()=>t(value=>value?Object.create(Object.getPrototypeOf(value),Object.getOwnPropertyDescriptors(value)):value),1000);return()=>{clearInterval(refresh),clearInterval(expiry)}'
    if code.count(analytics_before) != 1:
        raise RuntimeError('Analytics refresh patch no longer matches')
    code = code.replace(analytics_before, analytics_after)
    token_start, token_end = code.index('function cv('), code.index('function uv(')
    token_ui = code[token_start:token_end]
    token_changes = [
        ('function cv(){const{id:e}', 'function cv(){const[holdersStatus,setHoldersStatus]=v.useState("loading");const{id:e}'),
        ('v.useEffect(()=>{(async()=>{try{const[d,f]=await Promise.all([lg(e),sg(e)]);n(d),l(f||[]),o(!1)}catch(d){console.error(d),c("Failed to fetch token details"),o(!1)}})()},[e])',
         'v.useEffect(()=>{let alive=true;o(true);c(null);l([]);setHoldersStatus("loading");lg(e).then(d=>{if(!alive)return;n(d);o(false);sg(e).then(f=>{if(alive){l(f||[]);setHoldersStatus("ready")}}).catch(()=>{if(alive)setHoldersStatus("unavailable")})}).catch(()=>{if(alive){c("Token details are updating. Try again shortly.");o(false)}});return()=>{alive=false}},[e])'),
        ('children:r.length.toLocaleString()', 'children:holdersStatus==="ready"?r.length.toLocaleString():"—"'),
        ('children:"No holders found"', 'children:holdersStatus==="loading"?"Loading holders…":holdersStatus==="unavailable"?"Holder records are updating":"No holders found"'),
    ]
    for before, after in token_changes:
        if token_ui.count(before) != 1:
            raise RuntimeError('Token metadata/holder separation patch no longer matches')
        token_ui = token_ui.replace(before, after)
    code = code[:token_start] + token_ui + code[token_end:]
    code, reliability_count = load_source_module('ui_reliability').repair_views(code)
    # The wallet page keeps its live balance; its transaction list is the maintained
    # activity panel (complete archive history plus newer live rows, every row timed).
    account_start, account_end = code.index('function ov('), code.index('function iv(')
    account_ui = code[account_start:account_end]
    section_start = 'a.jsx("div",{className:"grid grid-cols-1 md:grid-cols-2 gap-8 mb-12",children:a.jsxs("div",{className:"glass-card flex items-center justify-between"'
    section_end = 'a.jsx("div",{className:"mb-8"})]})}'
    if account_ui.count(section_start) != 1 or account_ui.count(section_end) != 1: raise RuntimeError('Account activity boundary changed')
    left, right = account_ui.index(section_start), account_ui.index(section_end)
    if '"Transaction History"' not in account_ui[left:right]: raise RuntimeError('Account activity boundary changed')
    account_ui = account_ui[:left] + 'a.jsx(XerisHistoryRoute.AccountActivity,{address:e}),' + account_ui[right:]
    for before, after in [
        ('children:"Indexed Transactions"', 'children:"Transactions on live node"'),
        ('historyError:()=>{l([]);', 'enrich:false,historyError:()=>{l([]);'),
    ]:
        if account_ui.count(before) != 1: raise RuntimeError('Account summary boundary changed: ' + before)
        account_ui = account_ui.replace(before, after)
    code = code[:account_start] + account_ui + code[account_end:]
    # Dashboard activity reads the same complete, timed feed as the transaction pages.
    recent_start = 'a.jsx("div",{className:"space-y-3",children:activityStatus==="loading"?'
    recent_end = '"No recent activity in the retained window."})})'
    if code.count(recent_start) != 1 or code.count(recent_end) != 1: raise RuntimeError('Recent activity boundary changed')
    left = code.index(recent_start); right = code.index(recent_end, left) + len(recent_end)
    code = code[:left] + 'a.jsx(XerisHistoryRoute.RecentActivity,{})' + code[right:]
    recent_link = 'className:"text-brand-vibrant text-[10px] font-bold uppercase hover:underline",children:"Recent transactions"'
    if code.count(recent_link) != 1: raise RuntimeError('Recent activity link changed')
    code = code.replace(recent_link, recent_link.replace('Recent transactions', 'All transactions'))
    # A block time is always shown with its date; a bare clock time hides the day.
    for before, after in [
        ('children:new Date(b.poh_timestamp).toLocaleTimeString()',
         'title:window.XerisExplorerViews.formatUTC(b.poh_timestamp),children:[a.jsx("span",{className:"block text-white",children:window.XerisExplorerViews.relativeAge(b.poh_timestamp)}),window.XerisExplorerViews.formatDateTime(b.poh_timestamp)]'),
        ('children:o.timestamp?new Date(o.timestamp).toLocaleTimeString():"—"',
         'title:window.XerisExplorerViews.formatUTC(o.timestamp),children:o.timestamp?[a.jsx("span",{className:"block text-white",children:window.XerisExplorerViews.relativeAge(o.timestamp)}),window.XerisExplorerViews.formatDateTime(o.timestamp)]:"—"'),
        ('children:["Processed at ",new Date(t.poh_timestamp).toLocaleString()]', 'children:["Processed at ",window.XerisExplorerViews.formatDateTime(t.poh_timestamp)," · ",window.XerisExplorerViews.relativeAge(t.poh_timestamp)]'),
        ('value:t!=null&&t.poh_timestamp?new Date(t.poh_timestamp).toLocaleString():"N/A"', 'value:t!=null&&t.poh_timestamp?window.XerisExplorerViews.formatDateTime(t.poh_timestamp)+" · "+window.XerisExplorerViews.relativeAge(t.poh_timestamp):"—"'),
    ]:
        if code.count(before) != 1: raise RuntimeError('Block time presentation boundary changed: ' + before)
        code = code.replace(before, after)
    # Readable archive views wrap only Mainnet history routes; Testnet keeps the
    # recovered components. Every transform asserts its original boundary.
    routes = {
        'path:"/transactions",element:a.jsx(rv,{})': 'path:"/transactions",element:a.jsx(XerisHistoryRoute,{kind:"transactions",Fallback:rv})',
        'path:"/block/:slot",element:a.jsx(sv,{})': 'path:"/block/:slot",element:a.jsx(XerisHistoryRoute,{kind:"block",Fallback:sv})',
        'path:"/tx/:signature",element:a.jsx(av,{})': 'path:"/tx/:signature",element:a.jsx(XerisHistoryRoute,{kind:"transaction",Fallback:av})',
        # The Network page; the compiled view stays as its fallback. typeof keeps the route table
        # readable on its own (the route tests evaluate it without the page's constants).
        'path:"/stats",element:a.jsx(lv,{})': 'path:"/stats",element:a.jsx(typeof XerisNetworkRoute==="function"?XerisNetworkRoute:lv,{Fallback:lv})',
        # Pages kept as modules of their own (src/bootstrap.mjs PAGE_MODULES). Each is told which view to draw,
        # and keeps the compiled view as its fallback.
        'path:"/tokens",element:a.jsx(iv,{})': 'path:"/tokens",element:a.jsx(typeof XerisMarketRoute==="function"?XerisMarketRoute:iv,{view:"tokens",Fallback:iv})',
        'path:"/token/:id",element:a.jsx(cv,{})': 'path:"/token/:id",element:a.jsx(typeof XerisMarketRoute==="function"?XerisMarketRoute:cv,{view:"token",Fallback:cv})',
        'path:"/contracts",element:a.jsx(uv,{})': 'path:"/contracts",element:a.jsx(typeof XerisMarketRoute==="function"?XerisMarketRoute:uv,{view:"contracts",Fallback:uv})',
        'path:"/contract/:id",element:a.jsx(dv,{})': 'path:"/contract/:id",element:a.jsx(typeof XerisMarketRoute==="function"?XerisMarketRoute:dv,{view:"contract",Fallback:dv})',
        'path:"/pools",element:a.jsx(pv,{})': 'path:"/pools",element:a.jsx(typeof XerisMarketRoute==="function"?XerisMarketRoute:pv,{view:"pools",Fallback:pv})',
        'path:"/validators",element:a.jsx(mv,{})': 'path:"/validators",element:a.jsx(typeof XerisValidatorsRoute==="function"?XerisValidatorsRoute:mv,{view:"validators",Fallback:mv})',
        'path:"/balances",element:a.jsx(nv,{})': 'path:"/balances",element:a.jsx(typeof XerisWalletsRoute==="function"?XerisWalletsRoute:nv,{view:"wallets",Fallback:nv})',
    }
    for before, after in routes.items():
        if code.count(before) != 1: raise RuntimeError('Archive route boundary changed: ' + before)
        code = code.replace(before, after)
    extra = ','.join('a.jsx(Ce,{path:' + json.dumps(path) + ',element:a.jsx(XerisHistoryRoute,{kind:' + json.dumps(kind) + '})})'
        for path, kind in [('/history','blocks'),('/history/blocks','blocks'),('/history/transactions','transactions'),
            ('/history/block/:id','block'),('/history/transaction/:id','transaction'),('/history/address/:id','address')])
    # Addresses the compiled bundle never had: one validator (a validator is a wallet, so the wallet page is its
    # fallback) and the reader's watchlist (the wallets list is its fallback).
    extra += (',a.jsx(Ce,{path:"/validator/:address",element:a.jsx(typeof XerisValidatorsRoute==="function"?XerisValidatorsRoute:ov,{view:"validator",Fallback:ov})})'
              ',a.jsx(Ce,{path:"/watchlist",element:a.jsx(typeof XerisWalletsRoute==="function"?XerisWalletsRoute:nv,{view:"watchlist",Fallback:nv})})')
    anchor = 'a.jsxs(Wh,{children:['
    if code.count(anchor) != 1: raise RuntimeError('Archive router boundary changed')
    code = code.replace(anchor, anchor + extra + ',')
    # Qd is the bundle's useNavigate: a chart mark opens its block the way a link does.
    if code.count('function Qd(){let{isDataRoute:e}') != 1: raise RuntimeError('Navigation hook boundary changed')
    code = code.replace('function hv(){', 'const XerisKit=window.XerisExplorerKit(v),XerisHistoryRoute=window.XerisExplorerHistory(v,A,Dr),'
        'XerisNetworkRoute=typeof window.XerisExplorerNetwork==="function"?window.XerisExplorerNetwork(v,A,Qd):({Fallback})=>a.jsx(Fallback,{}),'
        # $r is the bundle's useParams and Dr its useLocation: a page module reads its own address with them.
        'XerisPage=name=>typeof window[name]==="function"?window[name](v,A,Qd,$r,Dr):({Fallback})=>a.jsx(Fallback,{}),'
        'XerisMarketRoute=XerisPage("XerisExplorerMarket"),XerisValidatorsRoute=XerisPage("XerisExplorerValidators"),'
        'XerisWalletsRoute=XerisPage("XerisExplorerWallets");function hv(){', 1)
    # Final asserted view patches live in their own modules and see the fully patched bundle: ui_money (values in the
    # reader's currency) and ui_home (dashboard). Each returns (code, asserted_count).
    for name in PATCH_MODULES:
        if not (ROOT / f'{name}.py').exists():
            raise RuntimeError(f'Patch module {name}.py is missing')
        code, extra = load_source_module(name).apply(code)
        reliability_count += extra
    # Only the first copy of the bundle to run may start the app. A request that
    # timed out and arrives after a retry has started stops here.
    code = ('if(window.XerisExplorerClaim&&!window.XerisExplorerClaim(new URL(import.meta.url).searchParams.get("boot")))'
            'throw new Error("Superseded explorer load");') + code
    out.write_text('assets/explorer-ui.js', code)
    # The browser fetches the bundle (largest, so first) and the whole startup graph at once instead of
    # discovering it one import level at a time. Same-origin, so CSP script-src 'self' holds.
    preload = ''.join(f'<link rel="modulepreload" href="/{name}">' for name in ('assets/explorer-ui.js?boot=1',) + CORE_MODULES + tuple(optional))
    # The head carries the link-preview defaults. The lines marked data-preview and the
    # og:url placeholder are rewritten per page by netlify/edge-functions/link-preview.js
    # (src/link-preview.mjs matches each whole line), so each stays alone on its line.
    out.write_text('index.html', '''<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark light">
<title data-preview="title">Xeris Explorer</title>
<meta name="description" content="Look up any wallet, transaction, block or token on the Xeris network, and follow the network as it happens." data-preview="description">
<meta name="theme-color" content="#010414">
<meta property="og:site_name" content="Xeris Explorer">
<meta property="og:type" content="website">
<meta property="og:title" content="Xeris Explorer" data-preview="og:title">
<meta property="og:description" content="Look up any wallet, transaction, block or token on the Xeris network, and follow the network as it happens." data-preview="og:description">
<!--preview:og:url-->
<meta property="og:image" content="@SITE@/og.png">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Xeris Explorer. Look up any wallet, transaction, block or token on the Xeris network.">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.ico">@PRELOAD@<link rel="preload" as="font" type="font/woff2" href="/fonts/inter-latin.woff2" crossorigin><link rel="preload" as="font" type="font/woff2" href="/fonts/plus-jakarta-sans-latin.woff2" crossorigin>
<link rel="stylesheet" href="/fonts/fonts.css">
@THEME@<link rel="stylesheet" href="/assets/explorer-ui.css"><link rel="stylesheet" href="/explorer.css"><link rel="stylesheet" href="/experience.css"><script src="/startup-guard.js"></script><script type="module" src="/bootstrap.mjs"></script>
</head><body class="bg-brand-navy text-text-body antialiased">
<a id="skip-to-content" class="skip-to-content" href="#startup-loader">Skip to explorer content</a>
<header class="network-bar"><div class="network-identification"><span class="network-price" id="network-price" hidden></span><strong>XERIS NETWORK EXPLORER</strong><span id="network-status" role="status">Connecting…</span><span id="network-freshness"></span></div>
<div class="quick-controls" id="quick-controls"></div></header>
<div class="data-notice" id="data-notice" role="status" hidden></div>
<main class="startup-loader" id="startup-loader" tabindex="-1"><span class="loading-ring" aria-hidden="true"></span><div class="startup-status" role="status" aria-live="polite"><h1 id="loading-title">Loading the explorer…</h1><p id="loading-detail">Preparing the latest verified data.</p><p class="loading-patience">This may take a moment…</p></div></main>
<div id="root" aria-busy="true"></div>
<footer class="site-footer" id="site-footer"><div id="site-footer-content"></div>
<div class="footer-network" id="footer-network"><span class="footer-network-label">Network</span><div class="network-choice" id="network-selector" role="group" aria-label="Explorer network"><button type="button" data-network="mainnet" aria-pressed="@MAINNET@">Mainnet Beta</button><button type="button" data-network="testnet" aria-pressed="@TESTNET@">Testnet</button></div></div></footer>
<noscript><style>.startup-loader{display:none}</style>This explorer needs JavaScript to verify and display the selected network.</noscript></body></html>'''.replace('@PRELOAD@', preload).replace('@SITE@', site_origin).replace('@THEME@', '<script src="/theme-core.js"></script>' if theme_core.exists() else '').replace('@TESTNET@', str(default_network == 'testnet').lower()).replace('@MAINNET@', str(default_network == 'mainnet').lower()))
    manifest = {'format': 1, 'recovered_ui': True, 'default_network': default_network,
        'read_only': True, 'source_sha256': hashlib.sha256(original.encode()).hexdigest(),
        'patched_ui_sha256': hashlib.sha256(code.encode()).hexdigest(), 'asserted_ui_corrections': len(changes) + len(token_changes) + 1 + reliability_count,
        'network_state': 'URL query; no persisted data or cross-network fallback',
        'patch_modules': ['ui_reliability', *PATCH_MODULES],
        'files': {name: hashlib.sha256((dist / name).read_bytes()).hexdigest() for name in sorted(out.written)}}
    out.write_text(MANIFEST, json.dumps(manifest, indent=2) + '\n')
    removed = out.remove_stale(owned)
    print(f'Built explorer: {len(manifest["files"])} files; {manifest["asserted_ui_corrections"]} asserted UI corrections'
          + (f'; removed {len(removed)} stale' if removed else ''))


if __name__ == '__main__':
    # --out DIR builds somewhere else (the tests use a temporary directory).
    build(Path(sys.argv[sys.argv.index('--out') + 1]) if '--out' in sys.argv else DIST)
