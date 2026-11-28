import { describe, expect, it } from 'vitest';
import { uuidV5 } from '../../src/domain/mensageria/ids';

describe('uuidV5', () => {
  it('bate com o vetor conhecido (namespace DNS, www.example.com)', () => {
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
  });

  it('é determinístico e muda com o nome', () => {
    expect(uuidV5('a:video.processado')).toBe(uuidV5('a:video.processado'));
    expect(uuidV5('a:video.processado')).not.toBe(uuidV5('a:video.falhou'));
    expect(uuidV5('qualquer')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('recusa namespace que não é UUID', () => {
    expect(() => uuidV5('x', 'nao-e-uuid')).toThrow('namespace');
  });
});
