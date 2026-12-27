/** Seitenleiste: gewählte Streifen und Befehle. */
import { S, attOf, connect, glueBeside, glueGroup, gluedTo, insertBeside, laneName, mergeInto, pushUndo, releaseKnot, reverseLane, save, settle, sideName, tidy, unglue, type End, type Kind, type Lane } from './model';
import { U, render, say } from './view';
import { fmt, removeSelection } from './editor';

let el: HTMLElement;
let refresh: () => void = () => {};
const KIND: Record<Kind, string> = { kfz: 'Kfz', bus: 'Bus', rad: 'Rad' };
const WIDTHS = [3.5, 3.25, 3.0, 2.0, 1.0];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function initPanel(box: HTMLElement, onRefresh: () => void) {
  el = box;
  refresh = onRefresh;
  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
}

function endInfo(l: Lane, e: End): string {
  const kid = l[e];
  if (!kid || !S.knots[kid]) return 'frei';
  const k = S.knots[kid], n = attOf(kid).length - 1;
  if (k.on && S.lanes[k.on.lane]) return `${e === 'b' ? 'fädelt ein in' : 'fädelt aus'} ${esc(laneName(S.lanes[k.on.lane]))} (bei ${fmt(k.on.s, 0)} m)`;
  return n > 0 ? `angedockt, ${n} weitere${n === 1 ? 'r' : ''} Streifen` : 'frei';
}

export function panel() {
  const ls = U.sel.map((id) => S.lanes[id]).filter(Boolean);
  const kn = U.knot ? S.knots[U.knot] : undefined;
  if (kn) {
    const list = attOf(kn.id);
    el.innerHTML = `<p><b>Knoten</b> mit ${list.length} Streifen</p>
      <ul>${list.map(([l, e]) => `<li>${esc(laneName(l))} <span class="muted">(${e === 'a' ? 'Anfang' : 'Ende'})</span></li>`).join('')}</ul>
      <p class="muted">Ziehen verschiebt den Knoten, alle Enden daran gehen mit.</p>
      <div class="row"><button data-a="release">Knoten auflösen</button></div>`;
    return;
  }
  if (!ls.length) {
    el.innerHTML = '<p class="muted">Nichts gewählt. Klick auf einen Streifen.</p>';
    return;
  }
  if (U.selGroup) {
    const glued = ls.filter((l) => l.glue).length;
    el.innerHTML = `<p><b>${esc(ls[0].name)}</b>: ganze Fahrbahn, ${ls.length} Streifen${glued ? `, ${glued} geklebt` : ''}</p>
      <p class="muted">Ziehen verschiebt nur diese Streifen. Klick auf einen Streifen wählt ihn allein.</p>
      <div class="row"><button class="prime" data-a="gluegroup">Fahrbahn kleben (parallel)</button>${glued ? '<button data-a="unglueall">Kleben lösen</button>' : ''}</div>
      <div class="row"><button data-a="del">Löschen</button></div>`;
    return;
  }
  if (ls.length === 1) {
    const L = ls[0];
    const host = L.glue ? S.lanes[L.glue.to] : undefined;
    const kids = gluedTo(L.id);
    el.innerHTML = `<p><b>${esc(laneName(L))}</b>${L.n && !L.conn ? ` <span class="muted">von ${L.n}</span>` : ''}</p>
      <div class="row"><span class="lbl">Breite</span><input type="number" step="0.05" min="0.3" value="${L.w.toFixed(2)}" data-a="w"> m</div>
      <div class="row"><span class="lbl"></span>${WIDTHS.map((w) => `<button data-a="ws" data-v="${w}" class="${Math.abs(L.w - w) < 0.01 ? 'on' : ''}">${fmt(w, w % 1 ? 2 : 1)}</button>`).join('')}</div>
      <div class="row"><span class="lbl">Art</span>${(Object.keys(KIND) as Kind[]).map((k) => `<button data-a="kind" data-v="${k}" class="${L.kind === k ? 'on' : ''}">${KIND[k]}</button>`).join('')}</div>
      ${
        host && L.glue
          ? `<div class="glue"><p>Klebt <b>${sideName(L.glue.side)}</b> an ${esc(laneName(host))}${L.glue.rev ? ' (Gegenrichtung)' : ''}</p>
             <div class="row"><span class="lbl">Abstand</span><input type="number" step="0.05" min="0" value="${L.glue.gap.toFixed(2)}" data-a="gap"> m <button data-a="unglue">lösen</button></div></div>`
          : ''
      }
      ${kids.length ? `<p class="muted">Daran kleben: ${kids.map((k) => esc(laneName(k))).join(', ')}</p>` : ''}
      <div class="row"><span class="lbl">Anfang</span><span class="grow">${endInfo(L, 'a')}</span>${L.a ? '<button data-a="free" data-v="a">lösen</button>' : ''}</div>
      <div class="row"><span class="lbl">Ende</span><span class="grow">${endInfo(L, 'b')}</span>${L.b ? '<button data-a="free" data-v="b">lösen</button>' : ''}</div>
      <div class="row"><button data-a="beside" data-v="1">+ Streifen links</button><button data-a="beside" data-v="-1">+ rechts</button></div>
      <div class="row"><button data-a="rev">Richtung umdrehen</button>${L.glue ? '' : `<button data-a="sharp" class="${L.sharp ? 'on' : ''}">Ecken</button>`}<button data-a="del">Löschen</button></div>`;
    return;
  }
  if (ls.length === 2) {
    const [A, B] = ls;
    el.innerHTML = `<p><span class="tag">A</span> ${esc(laneName(A))}<br><span class="tag">B</span> ${esc(laneName(B))}</p>
      <div class="row"><button class="prime" data-a="glue">Nebeneinander andocken: B an A</button></div>
      <div class="row"><button data-a="merge">Zusammenführen: A fädelt in B ein</button></div>
      <div class="row"><button data-a="connect">Verbinden A → B</button><button data-a="swap">A ⇄ B</button><button data-a="del">Beide löschen</button></div>`;
    return;
  }
  el.innerHTML = `<p>${ls.length} Streifen gewählt</p><div class="row"><button data-a="del">Löschen</button></div>`;
}

/** Befehl als ein Rückgängig-Schritt */
function act(fn: () => string | void) {
  pushUndo();
  const msg = fn();
  tidy();
  settle();
  save();
  if (msg) say(msg);
  refresh();
}

function onClick(ev: MouseEvent) {
  const b = (ev.target as HTMLElement).closest('button');
  if (!b) return;
  const a = b.dataset.a, v = b.dataset.v ?? '';
  if (a === 'del') return removeSelection();
  if (a === 'release' && U.knot)
    return act(() => {
      releaseKnot(U.knot!);
      U.knot = null;
      return 'Knoten aufgelöst, die Enden sind frei';
    });
  if (a === 'gluegroup') return act(() => glueGroup(U.sel, U.sel[0]));
  if (a === 'unglueall')
    return act(() => {
      for (const id of U.sel) if (S.lanes[id]) unglue(S.lanes[id]);
      return 'Kleben gelöst, alle Streifen frei';
    });
  const L = S.lanes[U.sel[0]], M = S.lanes[U.sel[1]];
  if (!L) return;
  switch (a) {
    case 'ws':
      return act(() => void (L.w = +v));
    case 'kind':
      return act(() => void (L.kind = v as Kind));
    case 'free':
      return act(() => {
        delete L[v as End];
        return 'Ende gelöst';
      });
    case 'unglue':
      return act(() => {
        unglue(L);
        return 'Gelöst, der Streifen ist wieder frei';
      });
    case 'beside':
      return act(() => {
        const id = insertBeside(L, +v as 1 | -1);
        U.sel = [id];
        return `Neuer Streifen ${+v > 0 ? 'links' : 'rechts'} daneben, klebt an ${laneName(L)}`;
      });
    case 'rev':
      return act(() => void reverseLane(L));
    case 'sharp':
      return act(() => void (L.sharp = !L.sharp));
    case 'glue':
      return M && act(() => glueBeside(M, L));
    case 'merge':
      return M && act(() => mergeInto(L, M));
    case 'connect':
      return (
        M &&
        act(() => {
          U.sel = [connect(L, M)];
          return 'Verbindung angelegt: Mitte ziehen formt die Kurve';
        })
      );
    case 'swap':
      U.sel = [U.sel[1], U.sel[0]];
      return refresh();
  }
}

function onChange(ev: Event) {
  const t = ev.target as HTMLInputElement;
  const L = S.lanes[U.sel[0]];
  const x = parseFloat(String(t.value).replace(',', '.'));
  if (!L || !Number.isFinite(x)) return;
  if (t.dataset.a === 'w' && x > 0.2) act(() => void (L.w = Math.round(x * 100) / 100));
  if (t.dataset.a === 'gap' && L.glue && x >= 0) act(() => void (L.glue!.gap = Math.round(x * 100) / 100));
  render();
}
