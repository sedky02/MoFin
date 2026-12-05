import { accountScope } from '../account-access/account-access';
import { fakeAccess } from '../../../test/support/fake-account-access';
import {
  GoalRecurrenceUnit,
  GoalStatus,
  GoalType,
  Prisma,
} from '@prisma/client';
import { createGoalSchema } from './dto/goals.dto';
import { GoalsService, resolvePeriodBounds } from './goals.service';

describe('GoalsService', () => {
  function makeService() {
    return new GoalsService(
      {} as never,
      {} as never,
      { assertAssignable: async () => null } as never,
    );
  }

  describe('evaluateStatus', () => {
    const target = new Prisma.Decimal('100');

    it('BALANCE: achieves as soon as progress reaches target, even mid-period', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.BALANCE,
        new Prisma.Decimal('100'),
        target,
        false,
        GoalStatus.IN_PROGRESS,
      );
      expect(status).toBe(GoalStatus.ACHIEVED);
    });

    it('BALANCE: stays IN_PROGRESS mid-period below target', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.BALANCE,
        new Prisma.Decimal('50'),
        target,
        false,
        GoalStatus.IN_PROGRESS,
      );
      expect(status).toBe(GoalStatus.IN_PROGRESS);
    });

    it('BALANCE: fails once period ends below target', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.BALANCE,
        new Prisma.Decimal('99'),
        target,
        true,
        GoalStatus.IN_PROGRESS,
      );
      expect(status).toBe(GoalStatus.FAILED);
    });

    it('BALANCE: stays ACHIEVED even if progress later dips below target', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.BALANCE,
        new Prisma.Decimal('10'),
        target,
        false,
        GoalStatus.ACHIEVED,
      );
      expect(status).toBe(GoalStatus.ACHIEVED);
    });

    it('INCOME: behaves like BALANCE (reach checkpoint)', () => {
      const service = makeService();
      expect(
        service.evaluateStatus(
          GoalType.INCOME,
          new Prisma.Decimal('100'),
          target,
          false,
          GoalStatus.IN_PROGRESS,
        ),
      ).toBe(GoalStatus.ACHIEVED);
    });

    it('EXPENSE: fails as soon as spending exceeds target, before period end', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.EXPENSE,
        new Prisma.Decimal('101'),
        target,
        false,
        GoalStatus.IN_PROGRESS,
      );
      expect(status).toBe(GoalStatus.FAILED);
    });

    it('EXPENSE: stays IN_PROGRESS mid-period while under target', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.EXPENSE,
        new Prisma.Decimal('50'),
        target,
        false,
        GoalStatus.IN_PROGRESS,
      );
      expect(status).toBe(GoalStatus.IN_PROGRESS);
    });

    it('EXPENSE: only achieves once period ends while under target', () => {
      const service = makeService();
      const status = service.evaluateStatus(
        GoalType.EXPENSE,
        new Prisma.Decimal('50'),
        target,
        true,
        GoalStatus.IN_PROGRESS,
      );
      expect(status).toBe(GoalStatus.ACHIEVED);
    });
  });

  describe('computeProgressAmount', () => {
    function makeServiceWithGroupedRows(rows: unknown[], openingBalance = '0') {
      const groupBy = jest.fn((_args: unknown) => Promise.resolve(rows));
      const findFirst = jest.fn((_args: unknown) =>
        Promise.resolve({ openingBalance: new Prisma.Decimal(openingBalance) }),
      );
      const prisma = { transactionItem: { groupBy }, account: { findFirst } };
      return {
        service: new GoalsService(
          prisma as never,
          fakeAccess() as never,
          { assertAssignable: async () => null } as never,
        ),
        groupBy,
        findFirst,
      };
    }

    // INCOME/EXPENSE just need a total, via a DB aggregate. `account` is there
    // to show an opening balance is never read for them.
    function makeServiceWithAggregate(sum: Prisma.Decimal | null) {
      const aggregate = jest.fn((_args: unknown) =>
        Promise.resolve({ _sum: { amount: sum } }),
      );
      const findFirst = jest.fn((_args: unknown) =>
        Promise.resolve({ openingBalance: new Prisma.Decimal('5000') }),
      );
      const prisma = { transactionItem: { aggregate }, account: { findFirst } };
      return {
        service: new GoalsService(
          prisma as never,
          fakeAccess() as never,
          { assertAssignable: async () => null } as never,
        ),
        aggregate,
        findFirst,
      };
    }

    it('BALANCE nets CREDIT/DEBIT from grouped DB rows, up to the boundary regardless of periodStart', async () => {
      const rows = [
        { direction: 'CREDIT', _sum: { amount: new Prisma.Decimal('100') } },
        { direction: 'DEBIT', _sum: { amount: new Prisma.Decimal('30') } },
      ];
      const { service, groupBy } = makeServiceWithGroupedRows(rows);
      const result = await service.computeProgressAmount(
        { type: GoalType.BALANCE, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-15'),
      );
      expect(result.toString()).toBe('70');
      expect(groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ userId: 'u1', accountId: 'a1' }),
        }),
      );
      // Filtered by occurredAt (when money moved), not createdAt, so a back-dated entry lands in
      // the same period as in AnalyticsService.
      const call = groupBy.mock.calls[0][0] as {
        where: { createdAt?: unknown; transaction?: { occurredAt?: unknown } };
      };
      expect(
        (call.where.transaction as { deletedAt?: unknown }).deletedAt,
      ).toBeNull();
      expect(call.where.createdAt).toBeUndefined();
      expect(call.where.transaction?.occurredAt).toEqual({
        lte: new Date('2026-01-15'),
      });
    });

    it('BALANCE treats a group with no matching rows (null _sum) as zero', async () => {
      const { service } = makeServiceWithGroupedRows([
        { direction: 'CREDIT', _sum: { amount: null } },
      ]);
      const result = await service.computeProgressAmount(
        { type: GoalType.BALANCE, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-15'),
      );
      expect(result.toString()).toBe('0');
    });

    it("BALANCE starts from the account's opening balance", async () => {
      const rows = [
        { direction: 'DEBIT', _sum: { amount: new Prisma.Decimal('200') } },
      ];
      const { service, findFirst } = makeServiceWithGroupedRows(rows, '5000');
      const result = await service.computeProgressAmount(
        { type: GoalType.BALANCE, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-15'),
      );
      expect(result.toString()).toBe('4800');
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'a1', userId: 'u1' } }),
      );
    });

    it('BALANCE counts the opening balance even before any entry', async () => {
      const { service } = makeServiceWithGroupedRows([], '5000');
      const result = await service.computeProgressAmount(
        { type: GoalType.BALANCE, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-01'),
      );
      expect(result.toString()).toBe('5000');
    });

    it("INCOME and EXPENSE leave the account's opening balance out", async () => {
      for (const type of [GoalType.INCOME, GoalType.EXPENSE]) {
        const { service, findFirst } = makeServiceWithAggregate(null);
        const result = await service.computeProgressAmount(
          { type, accountId: 'a1', userId: 'u1' },
          new Date('2026-01-01'),
          new Date('2026-01-31'),
          new Date('2026-01-15'),
        );
        expect(result.toString()).toBe('0');
        expect(findFirst).not.toHaveBeenCalled();
      }
    });

    it('INCOME sums matching items within the period via a DB aggregate', async () => {
      const { service, aggregate } = makeServiceWithAggregate(
        new Prisma.Decimal('200'),
      );
      const result = await service.computeProgressAmount(
        { type: GoalType.INCOME, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-15'),
      );
      expect(result.toString()).toBe('200');
      expect(aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ userId: 'u1', accountId: 'a1' }),
        }),
      );
      const call = aggregate.mock.calls[0][0] as {
        where: {
          createdAt?: unknown;
          transaction?: {
            occurredAt?: unknown;
            type?: unknown;
            category?: unknown;
          };
        };
      };
      expect(call.where.createdAt).toBeUndefined();
      expect(call.where.transaction?.occurredAt).toEqual({
        gte: new Date('2026-01-01'),
        lte: new Date('2026-01-15'),
      });
      // Matches the transaction's own `type`, not a category's, so uncategorized transactions still
      // count.
      expect(call.where.transaction?.type).toBe('INCOME');
      expect(
        (call.where.transaction as { deletedAt?: unknown }).deletedAt,
      ).toBeNull();
      expect(call.where.transaction?.category).toBeUndefined();
    });

    it('EXPENSE filters by the transaction type EXPENSE, not by category', async () => {
      const { service, aggregate } = makeServiceWithAggregate(
        new Prisma.Decimal('50'),
      );
      await service.computeProgressAmount(
        { type: GoalType.EXPENSE, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-15'),
      );
      const call = aggregate.mock.calls[0][0] as {
        where: { transaction?: { type?: unknown } };
      };
      expect(call.where.transaction?.type).toBe('EXPENSE');
    });

    it('INCOME/EXPENSE treats no matching rows (null sum) as zero', async () => {
      const { service } = makeServiceWithAggregate(null);
      const result = await service.computeProgressAmount(
        { type: GoalType.EXPENSE, accountId: 'a1', userId: 'u1' },
        new Date('2026-01-01'),
        new Date('2026-01-31'),
        new Date('2026-01-15'),
      );
      expect(result.toString()).toBe('0');
    });

    describe('category scope', () => {
      it('EXPENSE with a category counts only lines in that category, or unsplit transactions in it', async () => {
        const { service, aggregate } = makeServiceWithAggregate(
          new Prisma.Decimal('40'),
        );
        await service.computeProgressAmount(
          {
            type: GoalType.EXPENSE,
            accountId: 'a1',
            userId: 'u1',
            categoryId: 'c1',
          },
          new Date('2026-01-01'),
          new Date('2026-01-31'),
          new Date('2026-01-15'),
        );
        const call = aggregate.mock.calls[0][0] as {
          where: { OR?: unknown[] };
        };
        expect(call.where.OR).toEqual([
          { categoryId: 'c1' },
          {
            categoryId: null,
            transaction: {
              categoryId: 'c1',
              items: { every: { categoryId: null } },
            },
          },
        ]);
      });

      it('without a category counts every line of the type', async () => {
        const { service, aggregate } = makeServiceWithAggregate(null);
        await service.computeProgressAmount(
          {
            type: GoalType.EXPENSE,
            accountId: 'a1',
            userId: 'u1',
            categoryId: null,
          },
          new Date('2026-01-01'),
          new Date('2026-01-31'),
          new Date('2026-01-15'),
        );
        const call = aggregate.mock.calls[0][0] as { where: { OR?: unknown } };
        expect(call.where.OR).toBeUndefined();
      });

      function makeCreateService() {
        const create = jest.fn(async (args: unknown) => args);
        const assertAssignable = jest.fn(async () => null);
        const service = new GoalsService(
          { goal: { create } } as never,
          {
            assertAccess: jest.fn(async () => ({
              account: { id: 'a1', userId: 'owner' },
              role: 'OWNER',
            })),
          } as never,
          { assertAssignable } as never,
        );
        return { service, create, assertAssignable };
      }

      it("create checks the category against the account owner's ledger and the goal's type", async () => {
        const { service, create, assertAssignable } = makeCreateService();
        await service.create('member', {
          accountId: 'a1',
          name: 'Restaurants cap',
          type: GoalType.EXPENSE,
          categoryId: 'c1',
          targetAmount: '300',
          isRecurring: true,
          recurrenceUnit: GoalRecurrenceUnit.MONTH,
          periodStart: '2026-11-01',
        });
        expect(assertAssignable).toHaveBeenCalledWith(
          'owner',
          'EXPENSE',
          'c1',
          expect.anything(),
        );
        const { data } = create.mock.calls[0][0] as {
          data: { categoryId: string };
        };
        expect(data.categoryId).toBe('c1');
      });

      it('createGoalSchema rejects a category on a balance goal', () => {
        const result = createGoalSchema.safeParse({
          accountId: 'a1',
          name: 'Savings',
          type: 'BALANCE',
          categoryId: 'c1',
          targetAmount: '5000',
          periodStart: '2026-11-01',
          periodEnd: '2026-12-31',
        });
        expect(result.success).toBe(false);
      });
    });
  });

  describe('fixed goal end date', () => {
    const END_DAY = '2026-10-24';
    const STORED_END = new Date('2026-10-24T23:59:59.999Z');

    afterEach(() => jest.useRealTimers());

    it('stores a date-only end as the last instant of that day, on the goal and its instance', async () => {
      const create = jest.fn(async (args: unknown) => args);
      const prisma = { goal: { create } };
      const accountsService = {
        assertAccess: jest.fn(async () => ({
          account: { id: 'a1', userId: 'u1' },
          role: 'OWNER',
        })),
      };
      const service = new GoalsService(
        prisma as never,
        accountsService as never,
        { assertAssignable: async () => null } as never,
      );

      await service.create('u1', {
        accountId: 'a1',
        name: 'October cap',
        type: GoalType.EXPENSE,
        targetAmount: '100',
        isRecurring: false,
        periodStart: '2026-10-01',
        periodEnd: END_DAY,
      });

      const { data } = create.mock.calls[0][0] as {
        data: {
          periodStart: Date;
          periodEnd: Date;
          instances: { create: { periodStart: Date; periodEnd: Date } };
        };
      };
      expect(data.periodStart).toEqual(new Date('2026-10-01T00:00:00.000Z'));
      expect(data.periodEnd).toEqual(STORED_END);
      expect(data.instances.create.periodEnd).toEqual(STORED_END);
    });

    it('counts transactions on the end day, up to its last minute', async () => {
      const aggregate = jest.fn((_args: unknown) =>
        Promise.resolve({ _sum: { amount: new Prisma.Decimal('0') } }),
      );
      const service = new GoalsService(
        { transactionItem: { aggregate } } as never,
        {} as never,
        { assertAssignable: async () => null } as never,
      );

      await service.computeProgressAmount(
        { type: GoalType.EXPENSE, accountId: 'a1', userId: 'u1' },
        new Date('2026-10-01T00:00:00.000Z'),
        STORED_END,
        new Date('2026-10-26T09:00:00.000Z'),
      );

      const call = aggregate.mock.calls[0][0] as {
        where: { transaction: { occurredAt: { gte: Date; lte: Date } } };
      };
      const { gte, lte } = call.where.transaction.occurredAt;
      const counted = (iso: string) =>
        new Date(iso) >= gte && new Date(iso) <= lte;
      expect(counted('2026-10-24T00:00:00.000Z')).toBe(true);
      expect(counted('2026-10-24T12:00:00.000Z')).toBe(true);
      expect(counted('2026-10-24T23:59:00.000Z')).toBe(true);
      expect(counted('2026-10-25T00:00:00.000Z')).toBe(false);
    });

    function makeRolloverService(instance: { periodEnd: Date }) {
      // Applies the `periodEnd < now` filter the way the database would.
      const findMany = jest.fn(
        async ({ where }: { where: { periodEnd: { lt: Date } } }) =>
          instance.periodEnd < where.periodEnd.lt ? [instance] : [],
      );
      const update = jest.fn(async () => ({}));
      const aggregate = jest.fn(async () => ({
        _sum: { amount: new Prisma.Decimal('40') },
      }));
      const prisma = {
        goalInstance: { findMany, update, fields: { periodEnd: {} } },
        goal: { findMany: jest.fn(async () => []) },
        transactionItem: { aggregate },
      };
      return {
        service: new GoalsService(
          prisma as never,
          fakeAccess() as never,
          { assertAssignable: async () => null } as never,
        ),
        update,
      };
    }

    const instance = {
      id: 'i1',
      periodStart: new Date('2026-10-01T00:00:00.000Z'),
      periodEnd: STORED_END,
      targetAmount: new Prisma.Decimal('100'),
      status: GoalStatus.IN_PROGRESS,
      goal: {
        type: GoalType.EXPENSE,
        accountId: 'a1',
        userId: 'u1',
        isRecurring: false,
      },
    };

    it('does not finalize during its last day', async () => {
      jest.useFakeTimers({ now: new Date('2026-10-24T23:59:00.000Z') });
      const { service, update } = makeRolloverService(instance);

      await service.rolloverExpiredInstances();

      expect(update).not.toHaveBeenCalled();
    });

    it('finalizes once its last day is over', async () => {
      jest.useFakeTimers({ now: new Date('2026-10-25T00:00:00.000Z') });
      const { service, update } = makeRolloverService(instance);

      await service.rolloverExpiredInstances();

      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'i1' },
          data: expect.objectContaining({ status: GoalStatus.ACHIEVED }),
        }),
      );
    });

    it('reads as still running on its last day and as ended the next day', async () => {
      const goal = {
        id: 'g1',
        userId: 'u1',
        accountId: 'a1',
        type: GoalType.EXPENSE,
        isRecurring: false,
        instances: [instance],
      };
      const prisma = {
        goal: {
          findFirst: jest.fn(async () => goal),
          findFirstOrThrow: jest.fn(async () => goal),
        },
        transactionItem: {
          aggregate: jest.fn(async () => ({
            _sum: { amount: new Prisma.Decimal('40') },
          })),
        },
      };
      const service = new GoalsService(
        prisma as never,
        fakeAccess() as never,
        { assertAssignable: async () => null } as never,
      );

      jest.useFakeTimers({ now: new Date('2026-10-24T23:59:00.000Z') });
      expect((await service.findOne('u1', 'g1')).currentInstance?.status).toBe(
        GoalStatus.IN_PROGRESS,
      );

      jest.setSystemTime(new Date('2026-10-25T00:00:00.000Z'));
      expect((await service.findOne('u1', 'g1')).currentInstance?.status).toBe(
        GoalStatus.ACHIEVED,
      );
    });
  });

  describe('createGoalSchema', () => {
    const base = {
      accountId: 'a1',
      name: 'One day',
      type: GoalType.EXPENSE,
      targetAmount: '10',
      isRecurring: false,
    };

    it('accepts a fixed goal that starts and ends on the same date', () => {
      expect(
        createGoalSchema.safeParse({
          ...base,
          periodStart: '2026-10-24',
          periodEnd: '2026-10-24',
        }).success,
      ).toBe(true);
    });

    it('still rejects an end date before the start date', () => {
      expect(
        createGoalSchema.safeParse({
          ...base,
          periodStart: '2026-10-24',
          periodEnd: '2026-10-23',
        }).success,
      ).toBe(false);
    });
  });

  describe('list', () => {
    function makeServiceWithPrisma() {
      const paginate = jest.fn(async () => ({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      }));
      const prisma = { paginated: { goal: { paginate } } };
      return {
        service: new GoalsService(
          prisma as never,
          fakeAccess() as never,
          { assertAssignable: async () => null } as never,
        ),
        paginate,
      };
    }

    it('defaults to active goals only (archivedAt: null)', async () => {
      const { service, paginate } = makeServiceWithPrisma();
      await service.list('u1', { status: 'active', limit: 20, offset: 0 });
      expect(paginate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { account: accountScope('u1', 'view'), archivedAt: null },
        }),
      );
    });

    it('filters to archived goals only when status=archived', async () => {
      const { service, paginate } = makeServiceWithPrisma();
      await service.list('u1', { status: 'archived', limit: 20, offset: 0 });
      expect(paginate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            account: accountScope('u1', 'view'),
            archivedAt: { not: null },
          },
        }),
      );
    });

    it('applies no archived filter when status=all', async () => {
      const { service, paginate } = makeServiceWithPrisma();
      await service.list('u1', { status: 'all', limit: 20, offset: 0 });
      expect(paginate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { account: accountScope('u1', 'view') },
        }),
      );
    });
  });

  describe('assertAccess', () => {
    it('finds an archived goal — stopping a goal must not hide its history', async () => {
      const goal = { id: 'g1', userId: 'u1', archivedAt: new Date() };
      const prisma = { goal: { findFirst: jest.fn(async () => goal) } };
      const service = new GoalsService(
        prisma as never,
        fakeAccess() as never,
        { assertAssignable: async () => null } as never,
      );

      const result = await service.assertAccess('u1', 'g1');

      expect(result).toBe(goal);
      expect(prisma.goal.findFirst).toHaveBeenCalledWith({
        where: { id: 'g1', account: accountScope('u1', 'view') },
      });
    });
  });

  describe('restore', () => {
    it('clears archivedAt on an archived goal owned by the user', async () => {
      const prisma = {
        goal: {
          findFirst: jest.fn(async () => ({
            id: 'g1',
            userId: 'u1',
            archivedAt: new Date(),
            isRecurring: false,
            periodEnd: new Date(0),
          })),
          update: jest.fn(async () => ({ id: 'g1', archivedAt: null })),
        },
        goalInstance: {
          findMany: jest.fn(async () => []),
          fields: { periodEnd: {} },
        },
        $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
      };
      const service = new GoalsService(
        prisma as never,
        fakeAccess() as never,
        { assertAssignable: async () => null } as never,
      );

      await service.restore('u1', 'g1');

      expect(prisma.goal.findFirst).toHaveBeenCalledWith({
        where: { id: 'g1', account: accountScope('u1', 'view') },
      });
      expect(prisma.goal.update).toHaveBeenCalledWith({
        where: { id: 'g1' },
        data: { archivedAt: null },
      });
    });

    it('404s for a goal that is not archived or not owned', async () => {
      const prisma = {
        goal: { findFirst: jest.fn(async () => null), update: jest.fn() },
      };
      const service = new GoalsService(
        prisma as never,
        fakeAccess() as never,
        { assertAssignable: async () => null } as never,
      );

      await expect(service.restore('u1', 'g1')).rejects.toThrow('not found');
      expect(prisma.goal.update).not.toHaveBeenCalled();
    });
  });

  describe('markAchieved', () => {
    function setup({
      goal = {},
      current = {},
    }: {
      goal?: Record<string, unknown>;
      current?: Record<string, unknown> | null;
    } = {}) {
      const instance =
        current === null
          ? null
          : {
              id: 'gi1',
              periodStart: new Date('2026-12-01T00:00:00Z'),
              periodEnd: new Date('2099-12-31T23:59:59.999Z'),
              status: GoalStatus.IN_PROGRESS,
              targetAmount: new Prisma.Decimal(1000),
              ...current,
            };
      const prisma = {
        goal: {
          findFirst: jest.fn(async () => ({
            id: 'g1',
            userId: 'u1',
            accountId: 'a1',
            type: GoalType.INCOME,
            archivedAt: null,
            ...goal,
          })),
        },
        goalInstance: {
          findFirst: jest.fn(async () => instance),
          update: jest.fn(async () => instance),
          fields: { periodEnd: {} },
        },
        transactionItem: {
          aggregate: jest.fn(async () => ({
            _sum: { amount: new Prisma.Decimal(250) },
          })),
        },
      };
      const service = new GoalsService(
        prisma as never,
        fakeAccess() as never,
        { assertAssignable: async () => null } as never,
      );
      const findOne = jest
        .spyOn(service, 'findOne')
        .mockResolvedValue({ id: 'g1' } as never);
      return { prisma, service, findOne };
    }

    it('stores ACHIEVED on the open period even below the target', async () => {
      const { prisma, service, findOne } = setup();

      await service.markAchieved('u1', 'g1');

      expect(prisma.goalInstance.update).toHaveBeenCalledWith({
        where: { id: 'gi1' },
        data: expect.objectContaining({
          status: GoalStatus.ACHIEVED,
          progressAmount: new Prisma.Decimal(250),
        }),
      });
      expect(findOne).toHaveBeenCalledWith('u1', 'g1');
    });

    it('achieves an expense cap that is over its limit', async () => {
      const { prisma, service } = setup({ goal: { type: GoalType.EXPENSE } });

      await service.markAchieved('u1', 'g1');

      expect(prisma.goalInstance.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: GoalStatus.ACHIEVED }),
        }),
      );
    });

    it('only looks at a period that has started', async () => {
      const { prisma, service } = setup();

      await service.markAchieved('u1', 'g1');

      expect(prisma.goalInstance.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            goalId: 'g1',
            periodStart: { lte: expect.any(Date) },
          }),
          orderBy: { periodStart: 'desc' },
        }),
      );
    });

    it('leaves an already achieved period untouched', async () => {
      const { prisma, service } = setup({
        current: { status: GoalStatus.ACHIEVED },
      });

      await service.markAchieved('u1', 'g1');

      expect(prisma.goalInstance.update).not.toHaveBeenCalled();
    });

    it('refuses a cancelled goal', async () => {
      const { prisma, service } = setup({ goal: { archivedAt: new Date() } });

      await expect(service.markAchieved('u1', 'g1')).rejects.toThrow(
        'Restore this goal',
      );
      expect(prisma.goalInstance.update).not.toHaveBeenCalled();
    });

    it('refuses a goal with no open period', async () => {
      const { prisma, service } = setup({ current: null });

      await expect(service.markAchieved('u1', 'g1')).rejects.toThrow(
        'no open period',
      );
      expect(prisma.goalInstance.update).not.toHaveBeenCalled();
    });
  });

  describe('history', () => {
    it('returns the paginated shape and checks ownership first', async () => {
      const page = { data: [{ id: 'gi1' }], total: 15, limit: 1, offset: 0 };
      const paginate = jest.fn(async () => page);
      const goal = { id: 'g1', userId: 'u1' };
      const prisma = {
        goal: { findFirst: jest.fn(async () => goal) },
        paginated: { goalInstance: { paginate } },
      };
      const service = new GoalsService(
        prisma as never,
        fakeAccess() as never,
        { assertAssignable: async () => null } as never,
      );

      const result = await service.history('u1', 'g1', { limit: 1, offset: 0 });

      expect(prisma.goal.findFirst).toHaveBeenCalledWith({
        where: { id: 'g1', account: accountScope('u1', 'view') },
      });
      expect(result).toEqual({
        ...page,
        data: [{ id: 'gi1', progressSource: 'PERIOD_END' }],
      });
      expect(result.total).toBe(15);
      expect(paginate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { goalId: 'g1' },
          limit: 1,
          offset: 0,
        }),
      );
    });
  });

  describe('resolvePeriodBounds', () => {
    // UTC throughout: a local-time constructor would put a late transaction on the last day of the
    // month in another period depending on the server's TZ.
    it('MONTH: resolves calendar-month bounds in UTC regardless of server TZ', () => {
      // 23:30 UTC on Jan 31st — in a server TZ ahead of UTC (e.g. UTC+1),
      // local-time construction would wrongly place this in February.
      const anchor = new Date(Date.UTC(2026, 0, 31, 23, 30));
      const [start, end] = resolvePeriodBounds(
        anchor,
        GoalRecurrenceUnit.MONTH,
      );
      expect(start).toEqual(new Date(Date.UTC(2026, 0, 1)));
      expect(end).toEqual(new Date(Date.UTC(2026, 0, 31, 23, 59, 59, 999)));
    });

    it('MONTH: December rolls the period end into January of the next year, not local-time February', () => {
      const anchor = new Date(Date.UTC(2026, 11, 15));
      const [start, end] = resolvePeriodBounds(
        anchor,
        GoalRecurrenceUnit.MONTH,
      );
      expect(start).toEqual(new Date(Date.UTC(2026, 11, 1)));
      expect(end).toEqual(new Date(Date.UTC(2026, 11, 31, 23, 59, 59, 999)));
    });

    it('YEAR: resolves calendar-year bounds in UTC', () => {
      const anchor = new Date(Date.UTC(2026, 5, 15, 23, 30));
      const [start, end] = resolvePeriodBounds(anchor, GoalRecurrenceUnit.YEAR);
      expect(start).toEqual(new Date(Date.UTC(2026, 0, 1)));
      expect(end).toEqual(new Date(Date.UTC(2026, 11, 31, 23, 59, 59, 999)));
    });
  });
});

describe('GoalsService.runRollover lock', () => {
  function setup(locked: boolean) {
    const db = { $queryRaw: jest.fn(async () => [{ locked }]) };
    const prisma = {
      ...db,
      $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    };
    const service = new GoalsService(
      prisma as never,
      fakeAccess() as never,
      { assertAssignable: async () => null } as never,
    );
    const rollover = jest
      .spyOn(service, 'rolloverExpiredInstances')
      .mockResolvedValue(undefined);
    return { service, rollover, db };
  }

  it('rolls over when it holds the advisory lock', async () => {
    const { service, rollover, db } = setup(true);
    await service.runRollover();
    expect(rollover).toHaveBeenCalledTimes(1);
    expect(String(db.$queryRaw.mock.calls[0])).toContain(
      'pg_try_advisory_xact_lock',
    );
  });

  it('skips the run when another instance holds the lock', async () => {
    const { service, rollover } = setup(false);
    await service.runRollover();
    expect(rollover).not.toHaveBeenCalled();
  });
});
