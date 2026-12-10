import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager, Repository } from 'typeorm';

import { GamificationService } from '../gamification/gamification.service';
import { Item, ItemStatus } from '../items/item.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { RewardsService } from '../rewards/rewards.service';
import { Shop } from '../shops/shop.entity';
import { RoleCode } from '../users/role.entity';
import { User, UserStatus } from '../users/user.entity';

import { Claim, ClaimStatus } from './claim.entity';
import { ClaimsService } from './claims.service';

function makeApproveHarness(overrides: {
  claimStatus?: ClaimStatus;
  itemStatus?: ItemStatus;
  approvedCollectorId?: string | null;
  existingApprovedClaim?: Claim | null;
} = {}) {
  const donor = Object.assign(new User(), { id: 'donor-1', status: UserStatus.ACTIVE });
  const collector = Object.assign(new User(), { id: 'collector-1', status: UserStatus.ACTIVE });
  const item = Object.assign(new Item(), {
    id: 'item-1',
    title: 'Desk Lamp',
    donor,
    status: overrides.itemStatus ?? ItemStatus.ACTIVE,
    approvedCollectorId: overrides.approvedCollectorId ?? null,
  });
  const claim = Object.assign(new Claim(), {
    id: 'claim-1',
    item,
    collector,
    status: overrides.claimStatus ?? ClaimStatus.PENDING_APPROVAL,
  });

  const callOrder: string[] = [];

  const claimBuilder = {
    setLock: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn(async () => {
      callOrder.push('tx:lock-claim');
      return claim;
    }),
  };

  const itemBuilder = {
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn(async () => {
      callOrder.push('tx:lock-item');
      return item;
    }),
  };

  const txClaimRepo = {
    createQueryBuilder: jest.fn(() => claimBuilder),
    findOne: jest.fn(async () => overrides.existingApprovedClaim ?? null),
    save: jest.fn(async (row: Claim) => {
      callOrder.push('tx:save-claim');
      return row;
    }),
  };

  const txItemRepo = {
    createQueryBuilder: jest.fn(() => itemBuilder),
    update: jest.fn(async (id: string, changes: Partial<Item>) => {
      callOrder.push(`tx:update-item:${id}`);
      Object.assign(item, changes);
      return { affected: 1 };
    }),
  };

  const manager = {
    getRepository: jest.fn((entity: typeof Claim | typeof Item) => {
      if (entity === Claim) return txClaimRepo;
      if (entity === Item) return txItemRepo;
      throw new Error('Unexpected repository request');
    }),
  } as unknown as EntityManager;

  const commit = jest.fn(async () => {
    callOrder.push('tx:commit');
  });

  const claimsRepo = {
    findOne: jest.fn(async () => {
      throw new Error('approveClaim must lock inside transaction');
    }),
    save: jest.fn(async () => {
      throw new Error('approveClaim must save inside transaction');
    }),
    manager: {
      transaction: jest.fn(async (run: (em: EntityManager) => Promise<unknown>) => {
        callOrder.push('tx:start');
        const result = await run(manager);
        await commit();
        return result;
      }),
    },
  };

  const itemsRepo = {
    update: jest.fn(async () => {
      throw new Error('approveClaim must update item inside transaction');
    }),
  };

  const usersRepo = { findOne: jest.fn() };
  const shopsRepo = { findOne: jest.fn() };
  const notifications = {
    notifyItemClaimApproved: jest.fn(async () => {
      callOrder.push('notify:approved');
    }),
  };
  const rewards = { awardOnClaimComplete: jest.fn() };
  const gamification = { recordExchangeCompleted: jest.fn() };

  const service = new ClaimsService(
    claimsRepo as unknown as Repository<Claim>,
    itemsRepo as unknown as Repository<Item>,
    usersRepo as unknown as Repository<User>,
    shopsRepo as unknown as Repository<Shop>,
    notifications as unknown as NotificationsService,
    rewards as unknown as RewardsService,
    gamification as unknown as GamificationService,
  );

  return {
    service,
    donor,
    collector,
    item,
    claim,
    callOrder,
    claimsRepo,
    txClaimRepo,
    txItemRepo,
    claimBuilder,
    itemBuilder,
    commit,
    notifications,
  };
}

describe('ClaimsService.approveClaim transactional integrity', () => {
  it('locks claim and item inside a transaction, persists approval, and notifies only after commit', async () => {
    const {
      service,
      donor,
      collector,
      item,
      claim,
      callOrder,
      claimsRepo,
      claimBuilder,
      itemBuilder,
      txItemRepo,
      txClaimRepo,
      commit,
      notifications,
    } = makeApproveHarness();

    const result = await service.approveClaim({ sub: donor.id, roles: [RoleCode.CUSTOMER] }, claim.id);

    expect(result).toMatchObject({ id: claim.id, status: ClaimStatus.APPROVED });
    expect(claimsRepo.manager.transaction).toHaveBeenCalledTimes(1);
    expect(claimBuilder.setLock).toHaveBeenCalledWith('pessimistic_write', undefined, ['claim']);
    expect(itemBuilder.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(txItemRepo.update).toHaveBeenCalledWith(item.id, { approvedCollectorId: collector.id });
    expect(txClaimRepo.save).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(notifications.notifyItemClaimApproved).toHaveBeenCalledWith(collector.id, item.id, item.title);
    expect(callOrder).toEqual([
      'tx:start',
      'tx:lock-claim',
      'tx:lock-item',
      'tx:update-item:item-1',
      'tx:save-claim',
      'tx:commit',
      'notify:approved',
    ]);
  });

  it('does not notify collector when claim save rolls back inside the transaction', async () => {
    const { service, donor, claim, txClaimRepo, commit, notifications } = makeApproveHarness();
    txClaimRepo.save.mockRejectedValueOnce(new Error('db save failed'));

    await expect(service.approveClaim({ sub: donor.id, roles: [RoleCode.CUSTOMER] }, claim.id)).rejects.toThrow('db save failed');

    expect(commit).not.toHaveBeenCalled();
    expect(notifications.notifyItemClaimApproved).not.toHaveBeenCalled();
  });

  it('rejects concurrent approval when locked item already has approvedCollectorId', async () => {
    const { service, donor, claim, txItemRepo, txClaimRepo, commit, notifications } = makeApproveHarness({
      approvedCollectorId: 'other-collector',
    });

    await expect(service.approveClaim({ sub: donor.id, roles: [RoleCode.CUSTOMER] }, claim.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(txItemRepo.update).not.toHaveBeenCalled();
    expect(txClaimRepo.save).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(notifications.notifyItemClaimApproved).not.toHaveBeenCalled();
  });

  it('rejects concurrent approval when another approved claim already exists for the item', async () => {
    const { service, donor, claim, txItemRepo, txClaimRepo, commit } = makeApproveHarness({
      existingApprovedClaim: Object.assign(new Claim(), { id: 'claim-other', status: ClaimStatus.APPROVED }),
    });

    await expect(service.approveClaim({ sub: donor.id, roles: [RoleCode.CUSTOMER] }, claim.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(txItemRepo.update).not.toHaveBeenCalled();
    expect(txClaimRepo.save).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('rejects unauthorized approver and invalid states without mutating item or claim', async () => {
    const unauthorized = makeApproveHarness();
    await expect(
      unauthorized.service.approveClaim({ sub: 'outsider', roles: [RoleCode.CUSTOMER] }, unauthorized.claim.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(unauthorized.txItemRepo.update).not.toHaveBeenCalled();
    expect(unauthorized.txClaimRepo.save).not.toHaveBeenCalled();

    const wrongClaimState = makeApproveHarness({ claimStatus: ClaimStatus.APPROVED });
    await expect(
      wrongClaimState.service.approveClaim({ sub: wrongClaimState.donor.id, roles: [RoleCode.ADMIN] }, wrongClaimState.claim.id),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(wrongClaimState.txItemRepo.update).not.toHaveBeenCalled();

    const wrongItemState = makeApproveHarness({ itemStatus: ItemStatus.COMPLETE });
    await expect(
      wrongItemState.service.approveClaim({ sub: wrongItemState.donor.id, roles: [RoleCode.CUSTOMER] }, wrongItemState.claim.id),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(wrongItemState.txItemRepo.update).not.toHaveBeenCalled();
  });
});
