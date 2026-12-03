// The page: the first screen's instrument and the sections under it, fed by live.mjs.
import { on, start } from "./live.mjs";
import { instrument } from "./instrument.mjs";
import { below } from "./below.mjs";
import { statusHref } from "./ui.mjs";

const params = new URLSearchParams(location.search);
// ?flat: no full-height first screen (for tall screenshots)
if (params.has("flat")) document.querySelector(".hero").style.minHeight = "0";

// keep ?api= on the links between pages
const api = params.get("api");
if (api) for (const a of document.querySelectorAll("a[data-page]")) {
  const u = new URL(a.getAttribute("href"), location.href);
  u.searchParams.set("api", api);
  a.setAttribute("href", `${u.pathname.split("/").pop()}${u.search}${u.hash}`);
}

// the headline rises once, in two parts, 80 ms apart
const h1 = document.getElementById("h1");
h1.querySelectorAll(".part").forEach((p, i) => p.style.setProperty("--d", `${i * 80}ms`));
requestAnimationFrame(() => requestAnimationFrame(() => h1.classList.add("is-in")));

const first = instrument();
const rest = below();
on((l, what) => {
  if (what === "init" && l.world && !l.world.recorded) document.getElementById("status-link").href = statusHref(l.world);
  first.update(l, what);
  rest.update(l, what);
});
start();
