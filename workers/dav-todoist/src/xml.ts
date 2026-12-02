/**
 * Just enough XML for WebDAV request bodies: elements with resolved namespaces, and their text.
 * Workers have no DOMParser, and a CalDAV client sends small, well-formed documents.
 */
export type El = {
  ns: string;
  name: string;
  /** Unprefixed attributes, by name. CalDAV puts what matters in those (name, start, end). */
  attrs: Record<string, string>;
  children: El[];
  text: string;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === "#"
      ? String.fromCodePoint(
          e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)),
        )
      : (ENTITIES[e] ?? m),
  );

export const parseXml = (src: string): El | null => {
  const body = src
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "");
  const root: El = { ns: "", name: "", attrs: {}, children: [], text: "" };
  const stack: { el: El; scope: Map<string, string> }[] = [{ el: root, scope: new Map() }];
  const token =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([^\s>/]+)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(body))) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) {
      top.el.text += m[1];
      continue;
    }
    if (m[6] !== undefined) {
      top.el.text += decode(m[6]);
      continue;
    }
    const [, , closing, qname, attrs = "", selfClosing] = m as unknown as string[];
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const scope = new Map(top.scope);
    const plain: Record<string, string> = {};
    for (const a of attrs.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const value = decode(a[2] ?? a[3] ?? "");
      if (a[1] === "xmlns") scope.set("", value);
      else if (a[1]!.startsWith("xmlns:")) scope.set(a[1]!.slice(6), value);
      else plain[a[1]!.replace(/^[^:]*:/, "")] = value;
    }
    const colon = qname!.indexOf(":");
    const prefix = colon < 0 ? "" : qname!.slice(0, colon);
    const el: El = {
      ns: scope.get(prefix) ?? "",
      name: colon < 0 ? qname! : qname!.slice(colon + 1),
      attrs: plain,
      children: [],
      text: "",
    };
    top.el.children.push(el);
    if (!selfClosing) stack.push({ el, scope });
  }
  return root.children[0] ?? null;
};

export const kids = (el: El | undefined, ns: string, name: string) =>
  el?.children.filter((c) => c.ns === ns && c.name === name) ?? [];
export const kid = (el: El | undefined, ns: string, name: string) => kids(el, ns, name)[0];
/** Every descendant with this name, at any depth. */
export const find = (el: El | undefined, ns: string, name: string): El[] =>
  !el
    ? []
    : el.children.flatMap((c) => [
        ...(c.ns === ns && c.name === name ? [c] : []),
        ...find(c, ns, name),
      ]);

export const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
