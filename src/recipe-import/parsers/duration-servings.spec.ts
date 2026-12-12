import { parseIsoDurationMinutes } from './duration';
import { parseServings } from './servings';

describe('parseIsoDurationMinutes', () => {
  it.each([
    ['PT1H30M', 90],
    ['P0DT45M', 45],
    ['PT45M', 45],
    ['PT2H', 120],
    ['PT0M', 0],
    ['P1DT2H', 26 * 60],
    ['P1W', 7 * 24 * 60],
    ['PT90S', 2],
    ['pt1h30m', 90],
    ['  PT20M  ', 20],
    ['PT1,5H', 90],
    ['PT0.5H', 30],
    ['PT10M30S', 11],
  ])('%j donne %d minutes', (value, minutes) => {
    expect(parseIsoDurationMinutes(value)).toBe(minutes);
  });

  it.each([
    [''],
    ['P'],
    ['PT'],
    ['P1DT'],
    ['1h30'],
    ['45 minutes'],
    ['PT-5M'],
    ['P1Y'],
    ['P1M'],
    ['PTxM'],
    ['PT99999999H'],
    ['P'.repeat(100)],
    [45],
    [null],
    [undefined],
    [{ minutes: 5 }],
    [['PT5M']],
  ])('%j est invalide : absent', (value) => {
    expect(parseIsoDurationMinutes(value)).toBeUndefined();
  });
});

describe('parseServings', () => {
  it.each([
    ['4 personnes', 4],
    ['6 parts', 6],
    ['4', 4],
    ['Pour 8 personnes', 8],
    ['4-6 personnes', 4],
    ['Makes 12 cookies', 12],
    [4, 4],
    [2.4, 2],
    [['4', '4 personnes'], 4],
    [['pour la famille', '6 parts'], 6],
    [[8], 8],
  ])('%j donne %d', (value, servings) => {
    expect(parseServings(value)).toBe(servings);
  });

  it.each([
    [undefined],
    [null],
    [''],
    ['quelques parts'],
    [0],
    [-2],
    [0.2],
    [100000],
    [Number.NaN],
    [{ value: 4 }],
    [[]],
    [[{ a: 1 }, null]],
    [true],
  ])('%j est ignoré : absent', (value) => {
    expect(parseServings(value)).toBeUndefined();
  });
});
