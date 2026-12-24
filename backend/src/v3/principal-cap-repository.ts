import { supabase } from '../config/database';

const STROOPS_PER_USDC = 10_000_000n;

export class PrincipalCapRepositoryError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'PrincipalCapRepositoryError';
  }
}

export interface PrincipalCapBudget {
  limitUsdc: number;
  spentUsdc: number;
  reservedUsdc: number;
  remainingUsdc: number;
}

function toStroops(amountUsdc: number): string {
  if (!Number.isFinite(amountUsdc) || amountUsdc < 0) {
    throw new Error('Amount must be a non-negative finite number');
  }

  return BigInt(Math.round(amountUsdc * Number(STROOPS_PER_USDC))).toString();
}

function fromStroops(value: unknown): number {
  return Number(BigInt(String(value ?? '0'))) / Number(STROOPS_PER_USDC);
}

export class SupabasePrincipalCapRepository {
  async setDailyLimit(
    principalPublicKey: string,
    amountUsdc: number,
  ): Promise<void> {
    const { error } = await supabase.rpc('set_principal_daily_cap', {
      p_principal: principalPublicKey,
      p_limit_stroops: toStroops(amountUsdc),
    });

    if (error) throw error;
  }

  async clearDailyLimit(principalPublicKey: string): Promise<void> {
    const { error } = await supabase.rpc('clear_principal_daily_cap', {
      p_principal: principalPublicKey,
    });

    if (error) throw error;
  }

  async getBudget(
    principalPublicKey: string,
  ): Promise<PrincipalCapBudget | null> {
    const { data, error } = await supabase.rpc(
      'get_principal_daily_cap',
      { p_principal: principalPublicKey },
    );

    if (error) throw error;

    const row = Array.isArray(data) ? data[0] : data;

    if (!row || row.limit_stroops == null) return null;

    return {
      limitUsdc: fromStroops(row.limit_stroops),
      spentUsdc: fromStroops(row.spent_stroops),
      reservedUsdc: fromStroops(row.reserved_stroops),
      remainingUsdc: fromStroops(row.remaining_stroops),
    };
  }

  async reserve(
    principalPublicKey: string,
    amountUsdc: number,
  ): Promise<string | null> {
    const { data, error } = await supabase.rpc(
      'reserve_principal_daily_cap',
      {
        p_principal: principalPublicKey,
        p_amount_stroops: toStroops(amountUsdc),
      },
    );

    if (error) {
      if (error.message.includes('principal_daily_cap_exceeded')) {
        throw new PrincipalCapRepositoryError(
          'Principal daily spending cap exceeded',
          'principal_daily_cap_exceeded',
        );
      }

      throw error;
    }

    const row = Array.isArray(data) ? data[0] : data;

    return row?.reservation_id ?? null;
  }

  async commit(
    reservationId: string,
    actualAmountUsdc: number,
  ): Promise<void> {
    const { error } = await supabase.rpc(
      'commit_principal_daily_cap',
      {
        p_reservation_id: reservationId,
        p_actual_stroops: toStroops(actualAmountUsdc),
      },
    );

    if (error) throw error;
  }

  async release(reservationId: string): Promise<void> {
    const { error } = await supabase.rpc(
      'release_principal_daily_cap',
      { p_reservation_id: reservationId },
    );

    if (error) throw error;
  }
}
