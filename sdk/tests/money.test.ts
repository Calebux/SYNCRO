import { Money } from "../src/money.js";

describe("Money", () => {
  it("round-trips generated minor-unit values across Stellar decimal scales", () => {
    for (let decimals = 0; decimals <= 7; decimals += 1) {
      for (let sample = -100; sample <= 100; sample += 1) {
        const units = BigInt(sample) * 123456789012345678901n;
        const money = new Money(units, "USDC", decimals);
        const parsed = Money.parse(money.format(), money.assetCode, money.decimals);
        expect(parsed.minorUnits).toBe(units);
        expect(parsed.assetCode).toBe(money.assetCode);
        expect(parsed.decimals).toBe(decimals);
      }
    }
  });

  it("adds and compares only values with the same asset metadata", () => {
    const first = new Money(12n, "USDC", 7);
    const second = new Money(30n, "USDC", 7);

    expect(first.add(second).minorUnits).toBe(42n);
    expect(first.compare(second)).toBe(-1);
    expect(second.compare(new Money(30n, "USDC", 7))).toBe(0);
    expect(() => first.add(new Money(1n, "EUR", 2))).toThrow(/same asset/);
    expect(() => first.compare(new Money(1n, "USDC", 2))).toThrow(/same asset/);
  });

  it("rejects numeric amounts and values requiring rounding", () => {
    expect(() => Money.parse(0.1 as never, "USDC", 7)).toThrow(/decimal string/);
    expect(() => Money.parse("0.00000001", "USDC", 7)).toThrow(/decimal places/);
    expect(Money.parse("1.2300", "USDC", 2).format()).toBe("1.23");
  });
});
