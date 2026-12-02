import { checkPin } from '../../src/pin-rules.js'
import { loadValidators } from '../../src/schemas.js'
import {
  INFRA_DIR,
  OTHER_SETTINGS_SHA,
  pin,
  pinSchema2,
  registryEntry,
  SETTINGS_SHA,
  serialise
} from '../fixtures/gitops-files.js'

const validators = loadValidators(INFRA_DIR)
const PATH = 'environments/infradev/platform.json'
const SHA = '0000000000000000000000000000000000000000'
const OTHER_SHA = '1111111111111111111111111111111111111111'

function check(document, options = {}) {
  return checkPin({
    path: PATH,
    text: serialise(document),
    previousText: serialise(pin({ release: 'v0.3.0' })),
    entry: registryEntry(),
    validators,
    resolveTag: (tag) => (tag === 'v0.4.0' ? SHA : null),
    ...options
  }).map((problem) => problem.message)
}

describe('checkPin', () => {
  test('accepts the example pin', () => {
    expect(check(pin())).toEqual([])
  })

  test('refuses a tag that resolves to another commit', () => {
    expect(check(pin({ sha: OTHER_SHA }))).toContain(
      `v0.4.0 resolves to ${SHA}`
    )
  })

  test('refuses a tag that does not exist', () => {
    expect(check(pin({ release: 'v9.9.9' }))).toContain(
      'v9.9.9 resolves to nothing'
    )
  })

  test('refuses a SHA pin where the registry allows tags only', () => {
    const entry = registryEntry({ refs: ['tag'] })

    expect(check(pin({ release: SHA }), { entry })).toContain(
      'infradev accepts release tags only'
    )
  })

  test('refuses a SHA pin whose release is a different SHA', () => {
    expect(check(pin({ release: OTHER_SHA }))).toContain(
      'a SHA pin repeats the SHA as release'
    )
  })

  test('refuses a previousRelease that breaks the ledger', () => {
    expect(check(pin({ previousRelease: 'v0.2.0' }))).toContain(
      'previousRelease must be v0.3.0'
    )
  })

  test('requires a null previousRelease for the first pin', () => {
    expect(check(pin(), { previousText: null })).toContain(
      'previousRelease must be null'
    )
  })

  test('skips the ledger rule when no base is given', () => {
    expect(
      check(pin({ previousRelease: 'v0.1.0' }), { previousText: undefined })
    ).toEqual([])
  })

  test('refuses a pin in another environment folder', () => {
    expect(
      check(pin(), { path: 'environments/sandbox/platform.json' })
    ).toContain('environment must equal the folder and entry')
  })

  test('refuses a non-canonical pin', () => {
    expect(check(pin(), { text: JSON.stringify(pin()) })).toEqual([
      'pin is not in canonical serialisation'
    ])
  })

  test('refuses a pin that is not at environments/{env}/platform.json', () => {
    expect(check(pin(), { path: 'environments/infradev/other.json' })).toEqual([
      'pins live at environments/{env}/platform.json'
    ])
  })

  test('reports the schema problems of a schema 2 pin that has no settings', () => {
    const { settings, ...document } = pinSchema2()

    expect(check(document)).toContain(
      "/ must have required property 'settings'"
    )
  })

  test('refuses an operationId that is not the operation the change belongs to', () => {
    expect(check(pin(), { operationId: 'rel-v0-4-0-0000000009' })).toContain(
      'operationId must be rel-v0-4-0-0000000009'
    )
  })

  test('refuses a tag pin where the registry does not accept tags', () => {
    expect(check(pin(), { entry: registryEntry({ refs: ['sha'] }) })).toContain(
      'infradev does not accept tag pins'
    )
  })

  describe('the previousSettings ledger', () => {
    const previous = (document) => ({ previousText: serialise(document) })
    const schema2 = (overrides) =>
      pinSchema2({ previousRelease: 'v0.3.0', ...overrides })

    test('accepts schema 2 over schema 1 with a null previousSettings', () => {
      expect(check(schema2())).toEqual([])
    })

    test('refuses schema 2 over schema 1 with a previousSettings', () => {
      expect(check(schema2({ previousSettings: SETTINGS_SHA }))).toContain(
        'previousSettings must be null'
      )
    })

    test('accepts schema 2 over schema 2 carrying the replaced settings', () => {
      expect(
        check(
          schema2({
            settings: OTHER_SETTINGS_SHA,
            previousSettings: SETTINGS_SHA
          }),
          previous(pinSchema2({ release: 'v0.3.0' }))
        )
      ).toEqual([])
    })

    test('accepts the same settings carried by a new release', () => {
      expect(
        check(
          schema2({ previousSettings: SETTINGS_SHA }),
          previous(pinSchema2({ release: 'v0.3.0' }))
        )
      ).toEqual([])
    })

    test('refuses schema 2 over schema 2 with the wrong previousSettings', () => {
      expect(
        check(
          schema2({ previousSettings: OTHER_SETTINGS_SHA }),
          previous(pinSchema2({ release: 'v0.3.0' }))
        )
      ).toContain(`previousSettings must be ${SETTINGS_SHA}`)
    })

    test('refuses schema 2 over schema 2 with a null previousSettings', () => {
      expect(
        check(schema2(), previous(pinSchema2({ release: 'v0.3.0' })))
      ).toContain(`previousSettings must be ${SETTINGS_SHA}`)
    })

    test('refuses a schema 1 pin over a schema 2 pin', () => {
      expect(
        check(
          pin({ previousRelease: 'v0.3.0' }),
          previous(pinSchema2({ release: 'v0.3.0' }))
        )
      ).toContain('a schema 1 pin cannot replace a schema 2 pin')
    })

    test('accepts the first pin as schema 2 with a null previousSettings', () => {
      expect(
        check(schema2({ previousRelease: null }), { previousText: null })
      ).toEqual([])
    })

    test('refuses the first pin as schema 2 with a previousSettings', () => {
      expect(
        check(
          schema2({ previousRelease: null, previousSettings: SETTINGS_SHA }),
          { previousText: null }
        )
      ).toContain('previousSettings must be null')
    })

    test('skips the ledger when no base is given', () => {
      expect(
        check(schema2({ previousSettings: SETTINGS_SHA }), {
          previousText: undefined
        })
      ).toEqual([])
    })
  })
})
