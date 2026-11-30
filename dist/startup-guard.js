// If /bootstrap.mjs fails to load or never starts, the loader turns into a short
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
