import { v2 as cloudinary, UploadApiOptions, UploadApiResponse } from 'cloudinary';
import QRCode from 'qrcode';

import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';

import { safeFailure } from '../../common/utils/safe-log';
import { handoffLandingUrl, isHandoffV2Enabled } from '../handoff/handoff-config';
import { ItemPickupOption } from '../items/item.entity';

function trimTrailingSlash(input: string): string {
  return input.replace(/\/$/, '');
}

export interface ItemQrScope {
  pickupOption?: ItemPickupOption | string | null;
  dropoffLocationId?: string | null;
}

/**
 * Payload of an item's stored QR image. Partner shop intake (view, dropoff-in,
 * claim-out, recycle) scans the item-id URL, so it stays for anything that can
 * reach a shop. With HANDOFF_V2_ENABLED on, an exchange item with no drop-off
 * shop is handed over with the short-lived /handoff QR instead, so its stored
 * image only points at the /handoff landing page and carries no item id.
 */
export function itemQrContent(
  itemId: string,
  scope?: ItemQrScope,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (
    isHandoffV2Enabled(environment) &&
    scope?.pickupOption === ItemPickupOption.EXCHANGE &&
    !scope.dropoffLocationId
  ) {
    return handoffLandingUrl(environment);
  }
  // Encode a URL that can be handled by the backend (authenticated staff paths)
  const baseSource = environment.BACKEND_BASE_URL || environment.APP_BASE_URL || '';
  const base = baseSource ? trimTrailingSlash(baseSource) : '';
  if (base) {
    return `${base}/qr/item/${itemId}/view`;
  }
  // Fallback to encoding just the item id
  return itemId;
}

@Injectable()
export class QrImageService {
  private readonly logger = new Logger(QrImageService.name);

  private readonly cloudName = process.env.CLOUDINARY_CLOUD_NAME || '';
  private readonly apiKey = process.env.CLOUDINARY_API_KEY || '';
  private readonly apiSecret = process.env.CLOUDINARY_API_SECRET || '';
  private readonly folder = process.env.CLOUDINARY_QR_FOLDER || 'qrs';

  constructor() {
    if (!this.cloudName || !this.apiKey || !this.apiSecret) {
      this.logger.warn('Cloudinary credentials are not fully configured; QR uploads will fail.');
    }
    cloudinary.config({
      cloud_name: this.cloudName,
      api_key: this.apiKey,
      api_secret: this.apiSecret,
      secure: true,
    });
  }

  /**
   * Generate a QR PNG for an item and upload to Cloudinary.
   * Returns the publicly accessible URL to the PNG on success.
   */
  async generateAndUploadItemQrPng(itemId: string, scope?: ItemQrScope): Promise<string> {
    if (!itemId || typeof itemId !== 'string') {
      throw new InternalServerErrorException('Invalid item id for QR generation');
    }

    const qrContent = itemQrContent(itemId, scope);
    const png = await this.generatePng(qrContent);
    const url = await this.uploadToCloudinary(png, `item-${itemId}`);
    return url;
  }

  /**
   * Handoff v2 maintenance only (src/scripts/regenerate-item-qr-images.ts):
   * overwrites an item's stored QR image with one that encodes the public
   * /handoff landing page instead of the bare item id. The live handoff QR is
   * short-lived and never stored.
   */
  async regenerateItemQrAsHandoffLanding(itemId: string): Promise<string> {
    if (!itemId || typeof itemId !== 'string') {
      throw new InternalServerErrorException('Invalid item id for QR generation');
    }
    const png = await this.generatePng(handoffLandingUrl());
    return this.uploadToCloudinary(png, `item-${itemId}`, true);
  }

  private async generatePng(content: string): Promise<Buffer> {
    try {
      return await QRCode.toBuffer(content, {
        errorCorrectionLevel: 'M',
        type: 'png',
        margin: 1,
        scale: 8,
        color: { dark: '#000000', light: '#FFFFFF' },
      } as any);
    } catch (err) {
      this.logger.error(safeFailure('qr_png_generate', err));
      throw new InternalServerErrorException('Failed to generate QR PNG');
    }
  }

  private async uploadToCloudinary(png: Buffer, basename: string, invalidate = false): Promise<string> {
    const publicId = this.folder ? `${this.folder}/${basename}` : basename;
    const options: UploadApiOptions = {
      public_id: publicId,
      overwrite: true,
      resource_type: 'image',
      format: 'png',
      ...(invalidate ? { invalidate: true } : {}),
    };

    const res: UploadApiResponse = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
        if (error) return reject(error);
        if (!result) return reject(new Error('Empty Cloudinary response'));
        resolve(result);
      });
      stream.end(png);
    });

    const url = res.secure_url || res.url;
    if (!url) {
      this.logger.error('Cloudinary upload succeeded but no URL returned');
      throw new InternalServerErrorException('QR upload did not return a URL');
    }
    return url;
  }
}


