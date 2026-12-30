/** Links out of the app. */

/**
 * In an app on an iPhone or iPad a new window is made before its link is looked at. When the GitHub app then
 * takes the link, the window stays behind, blank. A link followed in place leaves nothing.
 * @param {string} url
 */
const inPlace = (url) => "standalone" in navigator && navigator.standalone === true && url.startsWith("https://github.com/");

/** @param {string} url */
export function openLink(url) {
  if (inPlace(url)) location.href = url;
  else window.open(url, "_blank", "noreferrer");
}

// The links in replies are made by the markdown parser: here is the one place that sees them all.
document.addEventListener(
  "click",
  (e) => {
    const a = e.target instanceof Element && e.target.closest("a[target=_blank]");
    if (a instanceof HTMLAnchorElement && inPlace(a.href)) a.removeAttribute("target");
  },
  true,
);
