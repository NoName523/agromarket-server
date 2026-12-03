import { describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { errorHandler } from '../middleware/errorHandler.js';

function mockResponse() {
  const response = {};
  response.status = vi.fn(() => response);
  response.json = vi.fn(() => response);
  return response;
}

describe('requireRole', () => {
  it('continues when the user has the required role', () => {
    const next = vi.fn();
    const response = mockResponse();
    requireRole('admin')({ user: { id: 1, role: 'admin' } }, response, next);
    expect(next).toHaveBeenCalledOnce();
    expect(response.status).not.toHaveBeenCalled();
  });

  it('returns 403 and stops when the role does not match', () => {
    const next = vi.fn();
    const response = mockResponse();
    requireRole('admin')({ user: { id: 2, role: 'user' } }, response, next);
    expect(response.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('requireAuth', () => {
  it('returns 401 when Authorization is missing', () => {
    const response = mockResponse();
    const next = vi.fn();
    requireAuth({ get: () => undefined }, response, next);
    expect(response.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('attaches the verified user to the request', () => {
    const token = jwt.sign({ role: 'user' }, process.env.JWT_SECRET, { subject: '7' });
    const req = { get: () => `Bearer ${token}` };
    const next = vi.fn();
    requireAuth(req, mockResponse(), next);
    expect(next).toHaveBeenCalledOnce();
    expect(req.user).toEqual({ id: 7, role: 'user' });
  });

  it('returns 401 for an expired token', () => {
    const token = jwt.sign({ role: 'user', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
    const response = mockResponse();
    const next = vi.fn();
    requireAuth({ get: () => `Bearer ${token}` }, response, next);
    expect(response.status).toHaveBeenCalledWith(401);
    expect(response.json.mock.calls[0][0].error).toMatch(/истёк/i);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('errorHandler in production', () => {
  it.each([['23514', 409], ['23503', 400]])('sanitizes PostgreSQL %s', (code, status) => {
    const response = mockResponse();
    const error = Object.assign(new Error('SELECT secret FROM private_table'), {
      code, table: 'private_table', constraint: 'secret_constraint', detail: 'private_table SQL',
    });
    errorHandler(error, {}, response, vi.fn());
    expect(response.status).toHaveBeenCalledWith(status);
    const json = JSON.stringify(response.json.mock.calls[0][0]);
    expect(json).not.toMatch(/SELECT|private_table|secret_constraint|SQL/i);
  });
  it('preserves a clear 400 client error message', () => {
    const response = mockResponse();
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      errorHandler(Object.assign(new Error('Invalid quantity'), { status: 400 }), {}, response, vi.fn());
      expect(response.status).toHaveBeenCalledWith(400);
      expect(response.json).toHaveBeenCalledWith({ error: 'Invalid quantity' });
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });
});
