import { Money } from "../money.js";
import type { SerializedMoney } from "../money.js";
import { ValidationError } from "../errors.js";

export type MoneyInput = Money | SerializedMoney;

export interface RoutePricingRule {
  price: Money;
  currency?: string;
  description?: string;
}

export interface PricingRuleInput {
  price: MoneyInput;
  currency?: string;
  description?: string;
}

type NestedPricingDeclaration = {
  defaultPrice?: MoneyInput;
  currency?: string;
  routes: Record<string, MoneyInput | PricingRuleInput>;
};

type DirectPricingDeclaration = {
  defaultPrice?: MoneyInput;
  currency?: string;
} & Record<string, MoneyInput | PricingRuleInput | string | undefined>;

export type PricingDeclarationInput =
  | MoneyInput
  | PricingRuleInput
  | NestedPricingDeclaration
  | DirectPricingDeclaration;

export interface PricingDeclaration {
  defaultPrice?: Money;
  currency?: string;
  routes: Record<string, RoutePricingRule>;
}

export interface RoutePricing {
  defaultPrice: Money;
  currency: string;
  match(method: string, path: string): RoutePricingRule;
}

const DEFAULT_PRICE = Money.parse("0.01", "USDC", 7);

export function pricing(input: PricingDeclarationInput): RoutePricing {
  const rawInput: unknown = input;
  if (typeof rawInput === "number") {
    throw new ValidationError("Pricing amounts must be Money values; number amounts are not supported.");
  }

  let defaultPrice = DEFAULT_PRICE;
  let defaultCurrency = DEFAULT_PRICE.assetCode;
  const routes: Record<string, RoutePricingRule> = {};

  if (isMoneyInput(input)) {
    defaultPrice = requireMoney(input, "defaultPrice");
    defaultCurrency = defaultPrice.assetCode;
  } else if (isPricingRuleInput(input)) {
    defaultPrice = requireMoney(input.price, "price");
    defaultCurrency = input.currency ?? defaultPrice.assetCode;
    if (defaultCurrency !== defaultPrice.assetCode) {
      throw new ValidationError("Pricing currency must match the default price asset code.");
    }
  } else if (typeof input === "object" && input !== null) {
    if ("defaultPrice" in input) {
      defaultPrice = requireMoney(input.defaultPrice, "defaultPrice");
    }
    if ("currency" in input) {
      if (typeof input.currency !== "string") {
        throw new ValidationError("Pricing currency must be a string.");
      }
      defaultCurrency = input.currency;
    }
    if (defaultCurrency !== defaultPrice.assetCode) {
      throw new ValidationError("Pricing currency must match the default price asset code.");
    }
    let rawRoutes: Record<string, unknown>;
    if ("routes" in input) {
      if (typeof input.routes !== "object" || input.routes === null || Array.isArray(input.routes)) {
        throw new ValidationError("Pricing routes must be an object.");
      }
      rawRoutes = input.routes as Record<string, unknown>;
    } else {
      rawRoutes = input as Record<string, unknown>;
    }

    for (const [key, val] of Object.entries(rawRoutes)) {
      if (key === "defaultPrice" || key === "currency" || key === "routes") continue;
      const upperKey = key.trim().toUpperCase();
      if (isMoneyInput(val)) {
        const price = requireMoney(val, `routes.${key}`);
        routes[upperKey] = { price, currency: price.assetCode };
      } else if (typeof val === "number") {
        throw new ValidationError(`Pricing amount for "${key}" must be a Money value.`);
      } else if (typeof val === "object" && val !== null && "price" in val) {
        const rule = val as Record<string, unknown>;
        const price = requireMoney(rule.price, `routes.${key}.price`);
        const currency = typeof rule.currency === "string" ? rule.currency : price.assetCode;
        if (currency !== price.assetCode) {
          throw new ValidationError(`Pricing currency for "${key}" must match its price asset code.`);
        }
        const description = typeof rule.description === "string" ? rule.description : undefined;
        routes[upperKey] = {
          price,
          currency,
          ...(description === undefined ? {} : { description }),
        };
      } else {
        throw new ValidationError(`Pricing rule for "${key}" must be a Money value or pricing rule.`);
      }
    }
  } else {
    throw new ValidationError("Pricing must be declared with Money values.");
  }

  return {
    defaultPrice,
    currency: defaultCurrency,
    match(method: string, path: string): RoutePricingRule {
      const upperMethod = method.toUpperCase();
      const exactKey1 = `${upperMethod} ${path}`;
      const exactKey2 = path;
      const wildcardKey = `${upperMethod} *`;

      const match1 = routes[exactKey1];
      if (match1) return match1;

      const match2 = routes[exactKey2];
      if (match2) return match2;

      const match3 = routes[wildcardKey];
      if (match3) return match3;

      for (const [pattern, rule] of Object.entries(routes)) {
        if (pattern.includes(' ')) {
          const parts = pattern.split(' ');
          const patMethod = parts[0];
          const patPath = parts[1];
          if (patMethod && patMethod !== '*' && patMethod !== upperMethod) continue;
          if (patPath && matchPath(patPath, path)) {
            return rule;
          }
        } else {
          if (matchPath(pattern, path)) {
            return rule;
          }
        }
      }

      return { price: defaultPrice, currency: defaultCurrency };
    }
  };
}

function requireMoney(value: unknown, label: string): Money {
  if (!isMoneyInput(value)) {
    throw new ValidationError(`${label} must be a Money value.`);
  }
  try {
    return Money.fromJSON(value);
  } catch (error) {
    throw new ValidationError(
      `${label} must be a valid Money value: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isMoneyInput(value: unknown): value is MoneyInput {
  return value instanceof Money
    || (typeof value === "object" && value !== null && "minorUnits" in value);
}

function isPricingRuleInput(value: unknown): value is PricingRuleInput {
  return typeof value === "object" && value !== null && "price" in value;
}

function matchPath(pattern: string, path: string): boolean {
  if (pattern === '*' || pattern === '/*') return true;
  if (pattern === path) return true;
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    if (path.startsWith(prefix)) return true;
  }
  return false;
}
