import { ImportConcurrencyService } from './import-concurrency.service';

describe('ImportConcurrencyService', () => {
  it('accorde 3 places puis refuse la 4e', () => {
    const service = new ImportConcurrencyService();
    const tokens = [
      service.tryAcquire(),
      service.tryAcquire(),
      service.tryAcquire(),
    ];

    expect(tokens.every((token) => token !== null)).toBe(true);
    expect(service.tryAcquire()).toBeNull();
  });

  it('rend une place à chaque libération', () => {
    const service = new ImportConcurrencyService();
    const first = service.tryAcquire();
    service.tryAcquire();
    service.tryAcquire();
    expect(service.tryAcquire()).toBeNull();

    first?.();

    expect(service.tryAcquire()).not.toBeNull();
    expect(service.tryAcquire()).toBeNull();
  });

  it('ignore une seconde libération du même jeton', () => {
    const service = new ImportConcurrencyService();
    const first = service.tryAcquire();
    service.tryAcquire();
    service.tryAcquire();

    first?.();
    first?.();

    // Une seule place est revenue : la 5e demande échoue.
    expect(service.tryAcquire()).not.toBeNull();
    expect(service.tryAcquire()).toBeNull();
  });
});
