import { ConfirmConcurrencyService } from './confirm-concurrency.service';
import { ImportConcurrencyService } from './import-concurrency.service';

describe('ConfirmConcurrencyService', () => {
  it('accorde 3 places puis refuse la 4e', () => {
    const service = new ConfirmConcurrencyService();
    const tokens = [
      service.tryAcquire(),
      service.tryAcquire(),
      service.tryAcquire(),
    ];

    expect(tokens.every((token) => token !== null)).toBe(true);
    expect(service.tryAcquire()).toBeNull();
  });

  it('rend une place à chaque libération, une seule fois par jeton', () => {
    const service = new ConfirmConcurrencyService();
    const first = service.tryAcquire();
    service.tryAcquire();
    service.tryAcquire();

    first?.();
    first?.();

    expect(service.tryAcquire()).not.toBeNull();
    expect(service.tryAcquire()).toBeNull();
  });

  it('ne partage pas ses places avec le compteur de l’aperçu', () => {
    const confirms = new ConfirmConcurrencyService();
    const previews = new ImportConcurrencyService();

    [1, 2, 3].forEach(() => previews.tryAcquire());

    expect(previews.tryAcquire()).toBeNull();
    expect(confirms.tryAcquire()).not.toBeNull();
  });
});
