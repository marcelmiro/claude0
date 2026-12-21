// The repo list: the new-session picker shows it and History's repo chips rank by it.
import { signal } from "@preact/signals";
import { bridgeBody, bridgeJson } from "./bridge-json.js";

/** @typedef {import("../../types").RepoEntry} RepoEntry */

export const repos = signal(loadSavedRepos()); // null = loading, [] = loaded; hydrated from the last fetch

// The phone→VM link can stall a request for seconds while the bridge answers in ~1ms, so
// the picker paints the last-fetched list immediately and revalidates behind it; a failed
// refresh keeps the held list rather than blanking it.
/** @returns {RepoEntry[] | null} */
function loadSavedRepos() {
  try {
    /** @type {RepoEntry[] | null} */
    const saved = bridgeBody(localStorage.getItem("claude0-repos") || "null");
    return Array.isArray(saved) ? saved : null;
  } catch {
    return null;
  }
}

export async function refreshRepos() {
  try {
    const r = await fetch("/repos");
    if (!r.ok) throw new Error(String(r.status));
    /** @type {RepoEntry[]} */
    const list = await bridgeJson(r);
    repos.value = list;
    try {
      localStorage.setItem("claude0-repos", JSON.stringify(list));
    } catch {
      /* private mode / quota — persistence is best-effort */
    }
  } catch {
    if (repos.value === null) repos.value = [];
  }
}
