import type { GateContext, GateFinding } from "../contract.ts";

const testPath = /(?:^|\/)tests?\/|\.(?:test|spec)\.[^/]+$/i;
const skip = /(?:\.\s*skip|\b(?:xit|xdescribe))\s*\(/;

// Git quotes paths with control characters and non-ASCII bytes. Match against
// the change manifest before attributing a finding to a path in the patch.
function headPath(header: string) {
  if (!header.startsWith('"')) return header.split("\t")[0]?.slice(2);
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(header)?.[1];
  if (!quoted) return;
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  };
  return quoted.slice(2).replace(/(?:\\[0-7]{3})+|\\./g, (value) => {
    if (value.length === 2) return escapes[value[1] as string] ?? value.slice(1);
    return new TextDecoder().decode(
      Uint8Array.from(value.slice(1).split("\\"), (n) => Number.parseInt(n, 8)),
    );
  });
}

/** Advisory signals on the verified diff. Never include source text in evidence. */
export async function testTampering(ctx: GateContext): Promise<GateFinding[]> {
  const findings: GateFinding[] = [];
  const added = new Set<string>();
  for (const file of ctx.change.files) {
    if (!testPath.test(file.path)) continue;
    if (file.status === "removed") {
      findings.push({
        severity: "medium",
        path: file.path,
        message: "Possible test tampering: test file deleted",
      });
    } else if (!file.binary && file.added > 0) added.add(file.path);
  }
  if (!added.size) return findings;
  let path: string | undefined;
  let line = 0;
  for (const text of (await ctx.reader.patch()).split("\n")) {
    if (text.startsWith("diff --git ")) {
      path = undefined;
      line = 0;
    } else if (!line && text.startsWith("+++ ")) {
      const name = headPath(text.slice(4));
      path = name && added.has(name) ? name : undefined;
    } else if (path && text.startsWith("@@ ")) {
      line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)?.[1] ?? 0);
    } else if (path && line && (text.startsWith("+") || text.startsWith(" "))) {
      if (text.startsWith("+") && skip.test(text))
        findings.push({
          severity: "medium",
          path,
          line,
          message: "Possible test tampering: test disabled",
        });
      line++;
    }
  }
  return findings;
}
