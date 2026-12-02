import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Claim, ClaimStatus } from '../claims/claim.entity';
import { User } from '../users/user.entity';

import { CreateReviewDto } from './dto/create-review.dto';
import { UserReview } from './user-review.entity';

export const REVIEW_REQUIRES_HANDOFF_MESSAGE = "You can review someone after you've completed a handoff with them";
const PUBLIC_REVIEWER_FALLBACK_NAME = 'TruCycle member';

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
    const reviewer = await this.users.findOne({ where: { id: reviewerId } });
    if (!reviewer) throw new NotFoundException('Reviewer not found');
    const target = await this.users.findOne({ where: { id: dto.targetUserId } });
    if (!target) throw new NotFoundException('Target user not found');

    // A review needs a completed handoff between the two accounts, in either direction.
    const completedHandoffs = await this.countCompletedHandoffs(reviewerId, dto.targetUserId);
    if (completedHandoffs === 0) {
      throw new ForbiddenException(REVIEW_REQUIRES_HANDOFF_MESSAGE);
    }

    // At most one review per completed handoff. The uq_reviewer_target constraint
    // also limits each pair to one review, so the effective cap is the smaller of the two.
    const existingReviews = await this.reviews.count({
      where: { reviewerUser: { id: reviewerId }, targetUser: { id: dto.targetUserId } },
    });
    if (existingReviews >= Math.min(completedHandoffs, 1)) {
      throw new ForbiddenException('You have already reviewed this user');
    }

    const entity = this.reviews.create({
      reviewerUser: reviewer,
      targetUser: target,
      rating: dto.rating.toFixed(1),
      comment: dto.comment ?? null,
    });
    const saved = await this.reviews.save(entity);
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
