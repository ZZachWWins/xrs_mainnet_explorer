"""Numbers in the recovered compiled views are written the reader's way.

build.py calls apply(code) last, with the fully patched bundle, and adds the
returned count to its asserted corrections. The views write every figure in one
English form ("28,853,866.0369052", 189,941, "0.30%"). Each place that draws a
figure now hands it to the page's number writer (src/numbers.mjs, reached as
window.XerisExplorerNumbers) with the reader's locale:

  NUM(x)    text the explorer formatted itself, rewritten digit for digit
  COUNT(x)  a whole number, grouped the reader's way

Each is written in place as "(window.XerisExplorerNumbers?.text?.(x)??(x))", so a
view needs no helper of its own and draws exactly what it drew before whenever
the writer is not there.

Only drawing is touched. window.XerisExplorerFormat keeps returning the exact
English text, because other code reads it back (the compact home figures, the
pool price checks, the "—" comparisons). Links, copied values, dates and the
small counters that sentence patterns match as bare digits ("Proposal #3",
"Approvals: 2 / 3") are left as they are.

Discipline is the same as the other patch modules: every replacement asserts
that its anchor occurs exactly once in the bundle, raising RuntimeError with a
clear label otherwise. A bundle that already carries these patches is refused.
"""
import json
from pathlib import Path


def NUM(expression):
    return '(window.XerisExplorerNumbers?.text?.(' + expression + ')??(' + expression + '))'


def COUNT(expression):
    return '(window.XerisExplorerNumbers?.count?.(' + expression + ')??(' + expression + '))'


# The replacements live in ui_numbers.json beside this file, as {label, before, after}, so the tests can
# read the same table. Each "before" occurs exactly once in the fully patched bundle; each "after" is the
# same text with its figures passed through NUM or COUNT, written out in full.
REPLACEMENTS = tuple((entry['label'], entry['before'], entry['after'])
    for entry in json.loads((Path(__file__).with_name('ui_numbers.json')).read_text(encoding='utf-8')))


def apply(code):
    """Returns (code, number_of_asserted_patches). Raises RuntimeError if a view changed."""
    asserted = 0

    def one(text, before, after, label):
        nonlocal asserted
        count = text.count(before)
        if count != 1:
            raise RuntimeError(f'ui_numbers, {label}: expected one match, found {count}')
        asserted += 1
        return text.replace(before, after, 1)

    if 'window.XerisExplorerNumbers?.' in code:
        raise RuntimeError('ui_numbers: the bundle already carries these patches')
    for label, before, after in REPLACEMENTS:
        code = one(code, before, after, label)
    return code, asserted
