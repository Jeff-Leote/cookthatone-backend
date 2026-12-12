import { extractSteps } from './steps';

describe('extractSteps', () => {
  it('sépare une chaîne par lignes, retire la numérotation et les lignes vides', () => {
    expect(
      extractSteps('1. Couper.\n\n2) Cuire.\nServir.  \n   ').steps,
    ).toEqual(['Couper.', 'Cuire.', 'Servir.']);
  });

  it('lit un tableau de chaînes', () => {
    expect(extractSteps(['Couper', '', '  ', 'Cuire']).steps).toEqual([
      'Couper',
      'Cuire',
    ]);
  });

  it('lit des HowToStep avec text, ou name à défaut', () => {
    expect(
      extractSteps([
        { '@type': 'HowToStep', text: 'Mélanger' },
        { '@type': 'HowToStep', name: 'Cuire' },
        { '@type': 'HowToStep', text: '', name: 'Servir' },
        { '@type': 'HowToStep' },
      ]).steps,
    ).toEqual(['Mélanger', 'Cuire', 'Servir']);
  });

  it('aplatit des HowToSection imbriquées sans reprendre leur nom', () => {
    const steps = extractSteps([
      {
        '@type': 'HowToSection',
        name: 'Section A',
        itemListElement: [
          { '@type': 'HowToStep', text: 'A1' },
          {
            '@type': 'HowToSection',
            name: 'Sous-section',
            itemListElement: [{ '@type': 'HowToStep', text: 'A2' }],
          },
        ],
      },
      'B1',
      { '@type': 'HowToSection', name: 'Section vide' },
      { '@type': 'HowToStep', text: 'C1' },
    ]).steps;
    expect(steps).toEqual(['A1', 'A2', 'B1', 'C1']);
  });

  it('accepte une section dont itemListElement est un seul objet', () => {
    expect(
      extractSteps({
        '@type': 'HowToSection',
        itemListElement: { '@type': 'HowToStep', text: 'Seule' },
      }).steps,
    ).toEqual(['Seule']);
  });

  it('ignore les astuces (HowToTip) et les valeurs d’un mauvais type', () => {
    expect(
      extractSteps([
        { '@type': 'HowToTip', text: 'Astuce' },
        42,
        null,
        true,
        { text: 7 },
        'Vraie étape',
      ]).steps,
    ).toEqual(['Vraie étape']);
  });

  it.each([[undefined], [null], [12], [true], [{}], [[]]])(
    'renvoie une liste vide pour %j',
    (value) => {
      expect(extractSteps(value).steps).toEqual([]);
    },
  );

  it('assainit chaque étape (script et balisage retirés)', () => {
    const { steps } = extractSteps([
      'Mélanger <b>bien</b><script>alert(1)</script>',
      { '@type': 'HowToStep', text: '<p>Cuire</p> &amp; servir' },
    ]);
    expect(steps).toEqual(['Mélanger bien', 'Cuire\n& servir']);
  });

  it('borne chaque étape à 2000 caractères', () => {
    expect(extractSteps(['a'.repeat(5000)]).steps[0]).toHaveLength(2000);
  });

  it('tronque à 100 étapes et le signale', () => {
    const many = Array.from({ length: 150 }, (_, i) => `Étape ${i + 1}`);
    const fromArray = extractSteps(many);
    expect(fromArray.steps).toHaveLength(100);
    expect(fromArray.truncated).toBe(true);
    expect(fromArray.steps[99]).toBe('Étape 100');

    const fromString = extractSteps(many.join('\n'));
    expect(fromString.steps).toHaveLength(100);
    expect(fromString.truncated).toBe(true);
  });

  it('ne signale pas de troncature à exactement 100 étapes', () => {
    const exact = Array.from({ length: 100 }, (_, i) => `Étape ${i + 1}`);
    const result = extractSteps(exact);
    expect(result.steps).toHaveLength(100);
    expect(result.truncated).toBe(false);
  });

  it('ne plante pas sur une imbrication très profonde', () => {
    let node: unknown = { '@type': 'HowToStep', text: 'Profonde' };
    for (let i = 0; i < 500; i++) {
      node = { '@type': 'HowToSection', itemListElement: [node] };
    }
    expect(() => extractSteps(node)).not.toThrow();
  });

  describe('chaîne unique découpée avant assainissement', () => {
    it('sépare aussi aux <br>, </p> et </li>', () => {
      expect(
        extractSteps('Couper<br>Cuire<br/>Servir</p>Déguster</li>Fin').steps,
      ).toEqual(['Couper', 'Cuire', 'Servir', 'Déguster', 'Fin']);
    });

    it('garde les vraies étapes malgré des lignes vides entre elles', () => {
      const text = Array.from({ length: 100 }, (_, i) => `Étape ${i + 1}`).join(
        '\r\n\r\n',
      );
      const result = extractSteps(text);
      expect(result.steps).toHaveLength(100);
      expect(result.truncated).toBe(false);
    });

    it('ne signale rien à exactement 400 segments, et signale au 401e', () => {
      const exact = extractSteps(`Première${'\n'.repeat(399)}`);
      expect(exact.steps).toEqual(['Première']);
      expect(exact.incomplete).toBe(false);
      expect(exact.truncated).toBe(false);

      const over = extractSteps(`Première${'\n'.repeat(400)}`);
      expect(over.steps).toEqual(['Première']);
      expect(over.incomplete).toBe(true);
      expect(over.truncated).toBe(false);
    });

    it('s’arrête après 400 segments : la suite est perdue et signalée', () => {
      const result = extractSteps(`Première${'\n'.repeat(5000)}Perdue`);
      expect(result.steps).toEqual(['Première']);
      expect(result.incomplete).toBe(true);
    });

    it('signale une chaîne coupée à 420 Ko, et pas une chaîne qui y tient', () => {
      expect(extractSteps('a'.repeat(420000)).incomplete).toBe(false);
      expect(extractSteps('a'.repeat(420001)).incomplete).toBe(true);
    });

    it('ne parle pas d’étapes tronquées quand ce sont les segments qui le sont', () => {
      const result = extractSteps(`Première${'\n'.repeat(5000)}`);
      expect(result.truncated).toBe(false);
    });

    it('borne chaque segment sans coût lié à sa taille', () => {
      const { steps } = extractSteps('a'.repeat(1000000));
      expect(steps).toHaveLength(1);
      expect(steps[0]).toHaveLength(2000);
    });

    it('n’y laisse aucun chevron', () => {
      const { steps } = extractSteps(
        '<b>gras</b> et 5 < 6\n&lt;img src=x onerror=alert(1)&gt;',
      );
      expect(steps.join('')).not.toMatch(/[<>]/);
    });
  });
});
