import { Money } from './money.js';

describe('Money', () => {
  it('keeps exact decimal arithmetic and serializes with two decimal places', () => {
    const result = Money.from({ amount: '0.10', currency: 'BRL' }).add(
      Money.from({ amount: '0.20', currency: 'BRL' }),
    );

    expect(result.toJSON()).toEqual({ amount: '0.30', currency: 'BRL' });
  });

  it('supports negative arithmetic results without rounding', () => {
    const result = Money.from({ amount: '1.00', currency: 'BRL' }).subtract(
      Money.from({ amount: '2.25', currency: 'BRL' }),
    );

    expect(result.negate().toString()).toBe('1.25');
    expect(result.isNegative()).toBe(true);
  });

  it.each(['', '1e2', 'NaN', 'Infinity', '1.001', ' 1.00'])(
    'rejects invalid amount %j',
    (amount) => {
      expect(() =>
        Money.from({ amount, currency: 'BRL' }),
      ).toThrow('Invalid monetary amount');
    },
  );

  it('rejects operations across currencies', () => {
    expect(() =>
      Money.from({ amount: '1.00', currency: 'BRL' }).add(
        Money.from({ amount: '1.00', currency: 'USD' }),
      ),
    ).toThrow('Currency mismatch');
  });
});
