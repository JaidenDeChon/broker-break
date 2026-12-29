import { describe, expect, test } from "bun:test";
import { extractConfirmLinks } from "../src/jobs";
import { htmlToText, linksIn } from "../src/mail-html";
import { dkimPassDomains } from "../src/mail-signatures";

const passes = (...results: string[]) =>
  dkimPassDomains([`Authentication-Results: mx.example.com; ${results.join("; ")}`]);

describe("who signed an email", () => {
  test("the ways mail servers write it", () => {
    expect(passes("dkim=pass (2048-bit key) header.d=mail.confirmco.com header.s=s1", "spf=pass")).toEqual([
      "mail.confirmco.com",
    ]);
    expect(passes("dkim=pass header.i=@ConfirmCo.com header.s=s1 header.b=abc")).toEqual(["confirmco.com"]);
    expect(passes("dkim=pass header.i=mail@confirmco.com", "dkim=pass header.d=sender.example")).toEqual([
      "confirmco.com",
      "sender.example",
    ]);
    // Some leave out their own name, so the first result comes first.
    expect(
      dkimPassDomains([
        "spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=confirmco.com; dkim=pass (signature was verified) header.d=confirmco.com;dmarc=pass",
      ]),
    ).toEqual(["confirmco.com"]);
  });

  test("a failed or missing signature counts for nobody", () => {
    expect(passes("dkim=fail header.d=confirmco.com", "spf=pass smtp.mailfrom=confirmco.com")).toEqual([]);
    expect(passes("dkim=none")).toEqual([]);
    expect(passes("arc=pass (i=1 dkim=pass dkdomain=confirmco.com)")).toEqual([]);
    expect(dkimPassDomains([])).toEqual([]);
  });

  test("only the server's own results are read, not words in quotes or comments", () => {
    expect(passes('dkim=pass header.i="a header.d=confirmco.com"@other.example')).toEqual(["other.example"]);
    expect(passes("dkim=fail (dkim=pass header.d=confirmco.com) header.d=other.example")).toEqual([]);
    expect(passes("spf=pass (from (a; dkim=pass header.d=confirmco.com) b) smtp.mailfrom=other.example")).toEqual([]);
    expect(passes('spf=pass (from "a) ; dkim=pass header.d=confirmco.com (b"@other.example)')).toEqual([]);
    expect(passes('spf=pass smtp.mailfrom="a\\"; dkim=pass header.d=confirmco.com; b"@other.example')).toEqual([]);
  });

  test("a header that can't be read to its end says nothing", () => {
    expect(passes('dkim=pass header.d=confirmco.com header.i="a')).toEqual([]);
    expect(passes("dkim=pass header.d=confirmco.com (a")).toEqual([]);
  });
});

describe("the HTML of an email as text", () => {
  test("hidden parts go, lines and characters stay", () => {
    expect(
      htmlToText(
        "<head><title>T</title></head><header>Hello</header><style>p{}</style><p>One  </p><!-- <b>no</b> --><div>5 &lt; 6 &#8211; &#x41;</div>",
      ),
    ).toBe("HelloOne\n5 < 6 – A");
    expect(htmlToText("<SCRIPT>a</script>b<script>c")).toBe("bc");
    expect(htmlToText("a &#99999999999; &#x110000; b")).toBe("a   b");
    expect(htmlToText("1 < 2")).toBe("1 < 2");
  });

  test("links come with the words they show", () => {
    expect(
      linksIn(
        `<a class="b" href="https://x.example/1"><b>Yes</b></a> <A HREF='https://x.example/2'>two<a href="https://x.example/3">three</a> <a name="top">no link</a> <abbr>x</abbr>`,
      ),
    ).toEqual([
      { href: "https://x.example/1", label: " Yes " },
      { href: "https://x.example/2", label: "two" },
      { href: "https://x.example/3", label: "three" },
    ]);
  });

  test("a link written oddly doesn't stop the others from being found", () => {
    const html =
      '<a href="https://confirmco.com/confirm/%zz">Confirm</a><a href="https://confirmco.com/confirm/2">Confirm</a>';
    expect(extractConfirmLinks({ html }, "confirmco.com")).toEqual([
      "https://confirmco.com/confirm/%zz",
      "https://confirmco.com/confirm/2",
    ]);
  });

  test("a long email is read in moments, however it's written", () => {
    const LENGTH = 1_000_000;
    const AT_MOST_MS = 1_000;
    const pieces = ["<head", "<script>", "<!--", "<", "<a ", '<a href="x">', "</a", " ", "&#", "<br ", "\n", "href="];
    for (const piece of pieces) {
      for (const end of ["", ">", "x</a>"]) {
        const html = piece.repeat(LENGTH / piece.length) + end;
        const started = performance.now();
        htmlToText(html);
        linksIn(html);
        expect(performance.now() - started, `${piece}…${end}`).toBeLessThan(AT_MOST_MS);
      }
    }
  });
});
