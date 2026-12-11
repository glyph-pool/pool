import { describe, expect, it } from "vitest";
import fixtures from "./ann.fixtures.json" with { type: "json" };
import { closure, identityToPubkey, type Move, Net, type Shape, shape } from "./ann.ts";

interface ShapeFixture {
  population: number;
  hex: string;
  sources: number[];
  control: number;
  output: number;
  core: number[];
  cone: number[];
  readers: number[];
  coupled: boolean;
  free: number;
  summary: {
    coupled: boolean;
    core: number;
    cone: number;
    readers: number;
    free: number;
  };
}

function movesOf(rows: readonly (readonly number[])[]): Move[] {
  return rows.map((row) => {
    const slot = row[0];
    const target = row[1];
    if (slot === undefined || target === undefined) {
      throw new Error("fixture move must have a slot and target");
    }
    return [slot, target];
  });
}

function expectShape(actual: Shape, fixture: ShapeFixture): void {
  expect([...actual.core].sort((a, b) => a - b)).toEqual(fixture.core);
  expect([...actual.cone].sort((a, b) => a - b)).toEqual(fixture.cone);
  expect(actual.readers).toEqual(fixture.readers);
  expect(actual.coupled).toBe(fixture.coupled);
  expect(actual.free).toBe(fixture.free);
  expect(actual.summary()).toEqual(fixture.summary);
}

describe("Qubic network bytes", () => {
  it("decodes canonical hex and the little-endian source table", () => {
    for (const fixture of [fixtures.coupled, fixtures.readers, fixtures.decoupled]) {
      const net = Net.fromHex(fixture.hex, fixture.population);
      expect(net.population).toBe(fixture.population);
      expect(net.hex()).toBe(fixture.hex);
      expect(net.sources()).toEqual(fixture.sources);
    }
  });

  it("accepts uppercase hex and keeps the canonical lowercase form", () => {
    expect(Net.fromHex(fixtures.coupled.hex.toUpperCase(), fixtures.coupled.population).hex()).toBe(
      fixtures.coupled.hex,
    );
  });

  it("reads u16 sources and writes u16 targets least significant byte first", () => {
    const net = Net.fromHex(fixtures.word.hex, fixtures.word.population);
    expect(net.sources()).toEqual(fixtures.word.sources);

    const moved = net.withMoves(movesOf(fixtures.word.moves));
    expect(moved.hex()).toBe(fixtures.word.moved_hex);
    expect(moved.sources()).toEqual(fixtures.word.moved_sources);
  });

  it("does not mutate the parent network", () => {
    const net = Net.fromHex(fixtures.coupled.hex, fixtures.coupled.population);
    const before = net.hex();
    const moved = net.withMoves(movesOf(fixtures.moved.moves));
    expect(net.hex()).toBe(before);
    expect(moved.hex()).not.toBe(before);
  });

  it("rejects malformed networks and moves", () => {
    expect(() => Net.fromHex("00", 1)).toThrow(RangeError);
    expect(() => Net.fromHex("zz", 1)).toThrow(TypeError);
    expect(() => new Net(new Uint8Array(34), -1)).toThrow(RangeError);

    const net = Net.fromHex(fixtures.coupled.hex, fixtures.coupled.population);
    expect(() => net.withMoves([[net.population * 3, 0]])).toThrow(RangeError);
    expect(() => net.withMoves([[0, 0x1_0000]])).toThrow(RangeError);
  });
});

describe("Qubic control/output structure", () => {
  it("keeps the prototype's coupled shape, core and sorted readers", () => {
    const fixture = fixtures.coupled;
    expectShape(
      shape(Net.fromHex(fixture.hex, fixture.population), fixture.control, fixture.output),
      fixture,
    );
  });

  it("sorts readers by slot even when the core reaches them out of order", () => {
    const fixture = fixtures.readers;
    expect(fixture.readers).toEqual([1, 2, 8]);
    expectShape(
      shape(Net.fromHex(fixture.hex, fixture.population), fixture.control, fixture.output),
      fixture,
    );
  });

  it("keeps the prototype's decoupled cone and free neurons", () => {
    const fixture = fixtures.decoupled;
    expectShape(
      shape(Net.fromHex(fixture.hex, fixture.population), fixture.control, fixture.output),
      fixture,
    );
  });

  it("uses the moved bytes to decouple the network", () => {
    const fixture = fixtures.moved;
    const net = Net.fromHex(fixtures.coupled.hex, fixtures.coupled.population).withMoves(
      movesOf(fixture.moves),
    );
    expect(net.hex()).toBe(fixture.hex);
    expect(net.sources()).toEqual(fixture.sources);
    expectShape(shape(net, fixture.control, fixture.output), fixture);
  });

  it("stops the backward closure at excluded neurons", () => {
    const sources = Net.fromHex(fixtures.coupled.hex, fixtures.coupled.population).sources();
    const stop = new Set(fixtures.closure_stop.stop);
    const reached = closure(sources, fixtures.closure_stop.start, stop);
    expect([...reached].sort((a, b) => a - b)).toEqual(fixtures.closure_stop.expected);
    expect(stop.has(2)).toBe(true);
    expect(reached.has(2)).toBe(false);
  });
});

describe("Qubic identity keys", () => {
  it("matches prototype public keys for canonical identities", () => {
    for (const fixture of fixtures.identities) {
      expect(identityToPubkey(fixture.identity)).toBe(fixture.pubkey);
    }
  });

  it("trims and uppercases the identity before decoding", () => {
    expect(identityToPubkey(`  ${fixtures.lowercase.identity}\n`)).toBe(fixtures.lowercase.pubkey);
  });

  it("rejects identities the prototype cannot decode", () => {
    expect(() => identityToPubkey("A".repeat(55))).toThrow(RangeError);
    expect(() => identityToPubkey(`${"A".repeat(55)}1`)).toThrow(RangeError);
    expect(() => identityToPubkey("Z".repeat(60))).toThrow(RangeError);
  });
});
