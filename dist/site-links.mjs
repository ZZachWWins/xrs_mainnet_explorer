// The Xeris sites the explorer links to. This is the single place to change them.
// The build (ui_home.py) also reads this list as written: keep each entry's label, description and href plain quoted text.
// Only https links on these exact hosts are ever rendered.
export const SITE_LINKS = Object.freeze([
  Object.freeze({id: 'dex', label: 'DEX', description: 'Swap tokens on Xeris', href: 'https://dex.xerisweb.com'}),
  Object.freeze({id: 'launchpad', label: 'Launchpad', description: 'Discover and launch new tokens', href: 'https://launchpad.xerisweb.com'}),
  Object.freeze({id: 'company', label: 'Xeris', description: 'About the Xeris network', href: 'https://xerisweb.com'}),
]);

const ALLOWED_HOSTS = new Set(['dex.xerisweb.com', 'launchpad.xerisweb.com', 'xerisweb.com']);
/** Returns the link's URL when it is a plain https link to a known Xeris host, else null. */
export function safeSiteLink(href) {
  try {
    const url = new URL(href);
    return url.protocol === 'https:' && ALLOWED_HOSTS.has(url.hostname) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
