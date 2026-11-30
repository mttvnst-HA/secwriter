import { describe, it, expect } from 'vitest';
import { parseSEC } from '../sec-parser.js';

const secTxt = (inner) => `<SEC><PRT><TXT>${inner}</TXT></PRT></SEC>`;

describe('parseSEC inline whitespace (single-pass emitter matches the old per-level collapse+trim)', () => {
  it.each([
    ['a <SBS> x </SBS>b', 'a xb'],
    [' a <BLD> b </BLD> c ', 'a <b>b</b> c'],
    ['a <SBS>  </SBS> b', 'a b'],
    ['a<!--c-->  <BRK/>  b', 'a b'],
    ['<TAI OPT="N  AVFAC"> x </TAI>', '<span class="mark-tai" data-opt="N AVFAC">x</span>'],
    ['x\n\t<ITA>\n y \n</ITA>\nz', 'x <em>y</em> z'],
  ])('%j -> %j', (inner, html) => {
    expect(parseSEC(secTxt(inner))[0].html).toBe(html);
  });
});

describe('parseSEC cost does not grow with nesting depth', () => {
  it('converts long text inside many nested inline elements in linear time', () => {
    const depth = 2000;
    const text = 'ab '.repeat(100000);
    const xml = secTxt(`${'<BLD>'.repeat(depth)}${text}${'</BLD>'.repeat(depth)}`);
    const t = performance.now();
    const [block] = parseSEC(xml);
    // The old per-level re-normalisation took well over 10 s here.
    expect(performance.now() - t).toBeLessThan(3000);
    expect(block.html.startsWith('<b>'.repeat(depth) + 'ab ab')).toBe(true);
  });

  it('reads only direct ROW / CEL / STY children, so nested ones add no rows or quadratic work', () => {
    const depth = 20000;
    const xml = `<SEC><PRT><TAB><WBK><STS>${'<STY SID="s">'.repeat(depth)}${'</STY>'.repeat(depth)}</STS>`
      + `<TDA><ROW><CEL><DTA>x</DTA></CEL></ROW>${'<ROW>'.repeat(depth)}${'</ROW>'.repeat(depth)}</TDA></WBK></TAB></PRT></SEC>`;
    const t = performance.now();
    const [block] = parseSEC(xml);
    expect(performance.now() - t).toBeLessThan(3000);
    expect(block.table.rows).toEqual([[{ text: 'x', colspan: 1, styleId: undefined }], []]);
  });
});
