import { JwtService } from '@nestjs/jwt';
import { Socket } from 'socket.io';
import type { DataSource, Repository } from 'typeorm';

import { sessionAccessStub, syntheticSessionId } from '../../testing/session-access-stub.test-support';
import { User, UserStatus } from '../users/user.entity';

import { MessagesPresenceService } from './messages-presence.service';
import { MessagesGateway } from './messages.gateway';
import { MessagesService } from './messages.service';

const saved = { ...process.env };

function fixture(query?: jest.Mock) {
  const jwt = new JwtService({ secret: 'synthetic-send-budget-key' });
  const users = { findOne: jest.fn().mockResolvedValue({ id: 'sender', status: UserStatus.ACTIVE }), find: jest.fn() };
  const messages = { getRoomOrFail: jest.fn().mockResolvedValue({ id: 'room' }), createDirectTextMessage: jest.fn().mockResolvedValue({ id: 'text' }) };
  const client = { id: 'synthetic-budget-socket', connected: true, rooms: new Set(), data: {},
    handshake: { auth: { token: jwt.sign({ sid: syntheticSessionId, sub: 'sender' }, { expiresIn: 60 }) }, headers: { 'x-forwarded-for': '81.2.69.7' }, query: {} },
    use: jest.fn(), disconnect: jest.fn(), emit: jest.fn(), join: jest.fn() };
  const gateway = new MessagesGateway(jwt, { markOnline: jest.fn().mockReturnValue(false) } as unknown as MessagesPresenceService,
    messages as unknown as MessagesService, users as unknown as Repository<User>, sessionAccessStub(),
    query ? ({ query } as unknown as DataSource) : undefined);
  return { gateway, client: client as unknown as Socket, messages };
}

describe('message:send shares the HTTP message_send account budget', () => {
  afterEach(() => { process.env = { ...saved }; });

  it('changes nothing while REQUEST_RATE_LIMITS is unset', async () => {
    delete process.env.REQUEST_RATE_LIMITS;
    const query = jest.fn();
    const { gateway, client, messages } = fixture(query);
    try {
      await gateway.handleConnection(client);
      await expect(gateway.handleSendMessage(client, { roomId: 'room', text: 'hello' })).resolves.toEqual({ event: 'message:sent', data: { id: 'text' } });
      expect(query).not.toHaveBeenCalled();
      expect(messages.createDirectTextMessage).toHaveBeenCalled();
    } finally { gateway.onModuleDestroy(); }
  });

  describe('when enabled', () => {
    beforeEach(() => {
      process.env.REQUEST_RATE_LIMITS = '{}';
      process.env.REQUEST_RATE_LIMIT_KEY = 'ab'.repeat(32);
      process.env.DB_LOGGING = 'false';
    });

    it('counts the authenticated account only (sockets keep their own address budget)', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: true, retry_after: 30 }]);
      const { gateway, client, messages } = fixture(query);
      try {
        await gateway.handleConnection(client);
        await gateway.handleSendMessage(client, { roomId: 'room', text: 'hello' });
        expect(query).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0][1].slice(0, 2)).toEqual(['message_send', 'account']);
        expect(query.mock.calls[0][1][3]).toBe(30);
        expect(JSON.stringify(query.mock.calls)).not.toContain('sender');
        expect(messages.createDirectTextMessage).toHaveBeenCalled();
      } finally { gateway.onModuleDestroy(); }
    });

    it('refuses with the gateway error shape and writes nothing once the budget is spent', async () => {
      const query = jest.fn().mockResolvedValue([{ allowed: false, retry_after: 12 }]);
      const { gateway, client, messages } = fixture(query);
      try {
        await gateway.handleConnection(client);
        await expect(gateway.handleSendMessage(client, { roomId: 'room', text: 'hello' }))
          .rejects.toMatchObject({ error: { status: 429, message: 'Too many requests. Try again shortly.', retryAfter: 12 } });
        expect(messages.getRoomOrFail).not.toHaveBeenCalled();
        expect(messages.createDirectTextMessage).not.toHaveBeenCalled();
      } finally { gateway.onModuleDestroy(); }
    });

    it('fails open when the shared counter is unavailable', async () => {
      const { gateway, client, messages } = fixture(jest.fn().mockRejectedValue(new Error('db down')));
      try {
        await gateway.handleConnection(client);
        await expect(gateway.handleSendMessage(client, { roomId: 'room', text: 'hello' })).resolves.toMatchObject({ event: 'message:sent' });
        expect(messages.createDirectTextMessage).toHaveBeenCalled();
      } finally { gateway.onModuleDestroy(); }
    });
  });
});
