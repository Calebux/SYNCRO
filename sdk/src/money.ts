/**
 * An exact monetary value represented as integer minor units.
 */
export class Money {
  readonly minorUnits: bigint;
  readonly assetCode: string;
  readonly decimals: number;

  constructor(minorUnits: bigint, assetCode: string, decimals: number) {
    if (typeof minorUnits !== "bigint") {
      throw new TypeError("minorUnits must be a bigint.");
    }
    validateMetadata(assetCode, decimals);

    this.minorUnits = minorUnits;
    this.assetCode = assetCode;
    this.decimals = decimals;
    Object.freeze(this);
  }

  static parse(value: string, assetCode: string, decimals: number): Money {
    validateMetadata(assetCode, decimals);
    if (typeof value !== "string" || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
      throw new TypeError("Money amount must be a decimal string.");
    }
    const scale = 10n ** BigInt(decimals);
    const negative = value.startsWith("-");
    const unsigned = negative ? value.slice(1) : value;
    const [whole = "", fraction = ""] = unsigned.split(".");
    if (fraction.length > decimals && /[1-9]/.test(fraction.slice(decimals))) {
      throw new RangeError(`Amount has more than ${decimals} decimal places.`);
    }

    const minorUnits =
      BigInt(whole) * scale +
      BigInt((fraction.slice(0, decimals) + "0".repeat(decimals)).slice(0, decimals) || "0");
    return new Money(negative ? -minorUnits : minorUnits, assetCode, decimals);
  }

  static fromJSON(value: unknown): Money {
    if (value instanceof Money) return value;
    if (typeof value !== "object" || value === null) {
      throw new TypeError("Serialized Money must be an object.");
    }
    const record = value as Record<string, unknown>;
    if (typeof record.minorUnits !== "string" || !/^(?:0|-?[1-9]\d*)$/.test(record.minorUnits)) {
      throw new TypeError("Serialized Money minorUnits must be an integer string.");
    }
    if (typeof record.assetCode !== "string" || typeof record.decimals !== "number") {
      throw new TypeError("Serialized Money must include assetCode and decimals.");
    }
    return new Money(BigInt(record.minorUnits), record.assetCode, record.decimals);
  }

  format(): string {
    const negative = this.minorUnits < 0n;
    const absolute = negative ? -this.minorUnits : this.minorUnits;
    if (this.decimals === 0) {
      return `${negative ? "-" : ""}${absolute.toString()}`;
    }

    const digits = absolute.toString().padStart(this.decimals + 1, "0");
    const splitAt = digits.length - this.decimals;
    return `${negative ? "-" : ""}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
  }

  add(other: Money): Money {
    this.assertSameAsset(other);
    return new Money(this.minorUnits + other.minorUnits, this.assetCode, this.decimals);
  }

  compare(other: Money): -1 | 0 | 1 {
    this.assertSameAsset(other);
    if (this.minorUnits < other.minorUnits) return -1;
    if (this.minorUnits > other.minorUnits) return 1;
    return 0;
  }

  toJSON(): SerializedMoney {
    return {
      minorUnits: this.minorUnits.toString(),
      assetCode: this.assetCode,
      decimals: this.decimals,
    };
  }

  private assertSameAsset(other: Money): void {
    if (!(other instanceof Money)) {
      throw new TypeError("Value must be Money.");
    }
    if (this.assetCode !== other.assetCode || this.decimals !== other.decimals) {
      throw new RangeError("Money values must use the same asset code and decimals.");
    }
  }
}

function validateMetadata(assetCode: string, decimals: number): void {
  if (
    typeof assetCode !== "string"
    || assetCode.trim().length === 0
    || assetCode !== assetCode.trim()
  ) {
    throw new TypeError("assetCode must be a non-empty trimmed string.");
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError("decimals must be an integer between 0 and 255.");
  }
}

export interface SerializedMoney {
  minorUnits: string;
  assetCode: string;
  decimals: number;
}
