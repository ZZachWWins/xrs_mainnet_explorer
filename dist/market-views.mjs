// The page module for the tokens list, one token, the pools list, the contracts list and one contract. Until its own views are written,
// every address it answers shows the compiled view it was given as its fallback.

/**
 * `tools`: {Link, useNavigate, useParams, useLocation, api, history, blockTimes, kit, network, storage, importModule}.
 * Returns the page component. Its props: `view` (which of the page's views to draw) and
 * `Fallback` (the compiled view for the same address).
 */
export function createMarketViews(React, tools = {}) {
  const h = React.createElement;
  return function Route({Fallback = null} = {}) { return Fallback ? h(Fallback) : null; };
}
