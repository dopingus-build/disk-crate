/**
 * @fileoverview Synchronous anti-FOUC theme bootstrapper loaded in `<head>`
 * before stylesheets so initial paint matches the user's saved theme without
 * requiring inline `<script>` under strict Content-Security-Policy.
 */
(function () {
  'use strict';
  try {
    var raw = localStorage.getItem('disk_crate_theme_v1');
    var valid = ['obi-dark', 'washi-light', 'crate-sepia', 'shibuya-night', 'system'];
    var pref = valid.indexOf(raw) !== -1 ? raw : 'obi-dark';
    var applied = pref === 'system'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'washi-light' : 'obi-dark')
      : pref;
    var themeColors = {
      'obi-dark': '#11100f',
      'washi-light': '#f6f3ec',
      'crate-sepia': '#ede4d3',
      'shibuya-night': '#0d111a'
    };
    document.documentElement.setAttribute('data-theme', applied);
    document.documentElement.setAttribute('data-theme-pref', pref);
    var meta = document.getElementById('themeColorMeta');
    if (meta && themeColors[applied]) {
      meta.setAttribute('content', themeColors[applied]);
    }
  } catch (e) {}
})();
