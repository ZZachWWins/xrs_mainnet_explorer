"""Headings in the recovered compiled views that read as one translation unit.

build.py calls apply(code) last, with the fully patched bundle, and adds the
returned count to its asserted corrections. The page translates rendered English
text node by text node (src/i18n.mjs), so a heading written as a text node plus
a two-tone span ("Latest " + <span>Transactions</span>) reaches a translator as
two loose words that cannot be reordered. Each heading below becomes one plain
sentence-case text; its element and classes stay, only the span goes.

Discipline is the same as ui_reliability.py and ui_money.py: every replacement is
scoped to the text of the view function that owns it and asserts that its anchor
occurs exactly once, raising RuntimeError with a clear label otherwise. A bundle
that already carries these patches is refused.
"""

HEADING_CLASS = 'text-4xl mb-2 text-white'
ACCENT_CLASS = 'text-brand-vibrant'

# (view function, the function that follows it in the bundle, leading text, accented word, single heading text)
HEADINGS = (
    ('rv', 'ul', 'Latest ', 'Transactions', 'Latest transactions'),
    ('lv', 'Xo', 'Network ', 'Analytics', 'Network analytics'),
    ('pv', 'mv', 'Liquidity ', 'Pools', 'Liquidity pools'),
    ('mv', 'hv', 'Network ', 'Validators', 'Network validators'),
)


def split_heading(lead, word, heading_class=HEADING_CLASS):
    return ('a.jsxs("h1",{className:"' + heading_class + '",children:["' + lead + '",a.jsx("span",{className:"'
        + ACCENT_CLASS + '",children:"' + word + '"})]})')


def plain_heading(text, heading_class=HEADING_CLASS):
    return 'a.jsx("h1",{className:"' + heading_class + '",children:"' + text + '"})'


# The block page's title, "Block " + <span>#123</span>, becomes the single text "Block 123",
# the same unit (pattern "Block ${}") the history pages already show for a block.
BLOCK_TITLE_BEFORE = ('a.jsxs("h1",{className:"text-3xl font-display font-bold text-white",children:["Block ",'
    'a.jsxs("span",{className:"text-brand-vibrant",children:["#",t.slot]})]})')
BLOCK_TITLE_AFTER = 'a.jsx("h1",{className:"text-3xl font-display font-bold text-white",children:"Block "+t.slot})'


def apply(code):
    """Returns (code, number_of_asserted_patches). Raises RuntimeError if a view changed."""
    asserted = 0

    def one(text, before, after, label):
        nonlocal asserted
        count = text.count(before)
        if count != 1:
            raise RuntimeError(f'ui_text, {label}: expected one match, found {count}')
        asserted += 1
        return text.replace(before, after, 1)

    def view(name, following, transform):
        nonlocal code
        start, end = f'function {name}(', f'function {following}('
        if code.count(start) != 1 or code.count(end) != 1:
            raise RuntimeError(f'ui_text, {name}: view boundary changed')
        left = code.index(start)
        right = code.find(end, left)
        if right < 0:
            raise RuntimeError(f'ui_text, {name}: view boundary is out of order')
        code = code[:left] + transform(code[left:right]) + code[right:]

    if any(plain_heading(single) in code for _, _, _, _, single in HEADINGS) or BLOCK_TITLE_AFTER in code:
        raise RuntimeError('ui_text: the bundle already carries these patches')

    for name, following, lead, word, single in HEADINGS:
        view(name, following, lambda text, lead=lead, word=word, single=single:
            one(text, split_heading(lead, word), plain_heading(single), f'{single} heading'))
    view('sv', 'dl', lambda text: one(text, BLOCK_TITLE_BEFORE, BLOCK_TITLE_AFTER, 'block title'))
    return code, asserted
