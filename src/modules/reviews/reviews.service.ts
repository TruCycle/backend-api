import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { COMMUNITY_MEMBER_LABEL } from '../../common/utils/public-name';
import { Claim, ClaimStatus } from '../claims/claim.entity';
import { User } from '../users/user.entity';

import { CreateReviewDto } from './dto/create-review.dto';
import { UserReview } from './user-review.entity';

export const REVIEW_REQUIRES_HANDOFF_MESSAGE = "You can review someone after you've completed a handoff with them";
const REVIEW_ALREADY_EXISTS_MESSAGE = 'You have already reviewed this user';
const PUBLIC_REVIEWER_FALLBACK_NAME = COMMUNITY_MEMBER_LABEL;

@Injectable()
export class ReviewsService {
  constructor(
    @InjectRepository(UserReview) private readonly reviews: Repository<UserReview>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Claim) private readonly claims: Repository<Claim>,
  ) {}

  async create(reviewerId: string, dto: CreateReviewDto) {
    if (reviewerId === dto.targetUserId) {
      throw new BadRequestException('You cannot review yourself');
    }
    // Check the handoff first, so an unknown target gets the same 403 as a real one.
    const completedHandoffs = await this.countCompletedHandoffs(reviewerId, dto.targetUserId);
    if (completedHandoffs === 0) {
      throw new ForbiddenException(REVIEW_REQUIRES_HANDOFF_MESSAGE);
    }

    // One review per pair (uq_reviewer_target), which also stays within completed handoffs.
    const existingReviews = await this.reviews.count({
      where: { reviewerUser: { id: reviewerId }, targetUser: { id: dto.targetUserId } },
    });
    if (existingReviews > 0) {
      throw new ForbiddenException(REVIEW_ALREADY_EXISTS_MESSAGE);
    }

    const reviewer = await this.users.findOne({ where: { id: reviewerId } });
    if (!reviewer) throw new NotFoundException('Reviewer not found');
    const target = await this.users.findOne({ where: { id: dto.targetUserId } });
    if (!target) throw new ForbiddenException(REVIEW_REQUIRES_HANDOFF_MESSAGE);

    const entity = this.reviews.create({
      reviewerUser: reviewer,
      targetUser: target,
      rating: dto.rating.toFixed(1),
      comment: dto.comment ?? null,
    });
    let saved: UserReview;
    try {
      saved = await this.reviews.save(entity);
    } catch (error) {
      // A concurrent submission can pass the count check; the unique constraint decides.
      if ((error as { code?: string })?.code === '23505') throw new ForbiddenException(REVIEW_ALREADY_EXISTS_MESSAGE);
      throw error;
    }
    return { id: saved.id, created_at: saved.createdAt.toISOString() };
  }

  async listForUser(userId: string) {
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const reviews = await this.reviews.find({
      where: { targetUser: { id: userId } },
      relations: { reviewerUser: true },
      order: { createdAt: 'DESC' },
      take: 100,
    });

    const aggregate = await this.reviews
      .createQueryBuilder('r')
      .select('r.target_user_id', 'target_user_id')
      .addSelect('AVG(r.rating)::float', 'avg_rating')
      .addSelect('COUNT(1)', 'reviews_count')
      .where('r.target_user_id = :userId', { userId })
      .groupBy('r.target_user_id')
      .getRawOne<{ avg_rating: number; reviews_count: string }>();

    const rating = aggregate ? Number(aggregate.avg_rating) : 0;
    const reviewsCount = aggregate ? Number(aggregate.reviews_count) : 0;

    return {
      rating: Math.round(rating * 10) / 10,
      reviews_count: reviewsCount,
      reviews: reviews.map((r) => ({
        id: r.id,
        rating: parseFloat(r.rating as unknown as string),
        comment: r.comment ?? null,
        reviewer: {
          id: r.reviewerUser.id,
          name: this.publicReviewerName(r.reviewerUser),
        },
        created_at: r.createdAt.toISOString(),
      })),
    };
  }

  private countCompletedHandoffs(reviewerId: string, targetId: string): Promise<number> {
    return this.claims
      .createQueryBuilder('c')
      .innerJoin('c.item', 'i')
      .where('c.status = :status', { status: ClaimStatus.COMPLETE })
      .andWhere(
        '((i.donor_id = :reviewerId AND c.collector_id = :targetId) OR ' +
          '(i.donor_id = :targetId AND c.collector_id = :reviewerId))',
        { reviewerId, targetId },
      )
      .getCount();
  }

  // Public listings never derive a name from the email address.
  private publicReviewerName(user: User): string {
    const firstName = typeof user.firstName === 'string' ? user.firstName.trim() : '';
    return firstName || PUBLIC_REVIEWER_FALLBACK_NAME;
  }
}
