import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  loadContext,
  singleEnvironment,
  validateCatalogue,
  validateEnvironmentsRepo,
  validatePinOnMain,
  validatePinsChange,
  validateTenantsChange,
  validateTenantsOnMain
} from '../../src/validate.js'
import { loadValidators } from '../../src/schemas.js'
import {
  ENVIRONMENTS_DIR,
  environmentParams,
  globalParams,
  INFRA_DIR,
  alphaTeam,
  betaTeam,
  OTHER_SETTINGS_SHA,
  OTHER_SETTINGS_TAG,
  pin,
  pinSchema2,
  registryEntry,
  researchTeam,
  serialise,
  SETTINGS_SHA,
  SETTINGS_TAG,
  teamPath
} from '../fixtures/gitops-files.js'
import { createRepository } from '../helpers/repository.js'

const context = loadContext({
  infraDir: INFRA_DIR,
  environmentsDir: ENVIRONMENTS_DIR
})
const WRITER = 'ai-platform-orchestrator[bot]'
const SHA = '0000000000000000000000000000000000000000'

let repository
let base

beforeEach(() => {
  repository = createRepository()
  repository.write('README.md', '# state\n')
  base = repository.commit('chore: initialise')
})

afterEach(() => repository.destroy())

function messages(result) {
  return (result.problems ?? result).map((problem) => problem.message)
}

function submitTeam(document) {
  repository.write(teamPath(document), serialise(document))
  return repository.commit(`chore: write ${document.team.slug}`)
}

describe('validateTenantsChange', () => {
  test('accepts a key team written by the App', () => {
    const head = submitTeam(alphaTeam())

    expect(
      validateTenantsChange({
        repoDir: repository.dir,
        base,
        head,
        context,
        author: WRITER,
        operationId: alphaTeam().operationId
      })
    ).toEqual({ environment: 'infradev', problems: [], notices: [] })
  })

  describe('where team registrations are off', () => {
    const { entra } = registryEntry()
    const withoutRegistrations = {
      ...context,
      registry: {
        ...context.registry,
        environments: [
          registryEntry({ entra: { ...entra, teamRegistrations: false } })
        ]
      }
    }

    function validateBeta(withContext) {
      const head = submitTeam(betaTeam())

      return validateTenantsChange({
        repoDir: repository.dir,
        base,
        head,
        context: withContext,
        author: WRITER,
        operationId: betaTeam().operationId
      })
    }

    test('accepts a federation and gives a notice for it', () => {
      expect(validateBeta(withoutRegistrations)).toEqual({
        environment: 'infradev',
        problems: [],
        notices: [
          {
            code: 'registration-not-enabled',
            file: teamPath(betaTeam()),
            team: 'beta',
            message:
              'registration not enabled in infradev: 1 federation of beta is accepted but not applied'
          }
        ]
      })
    })

    test('gives no notice where registrations are enabled', () => {
      expect(validateBeta(context).notices).toEqual([])
    })

    test('gives no notice for a file it refuses', () => {
      const consumer = {
        ...withoutRegistrations,
        registry: {
          ...withoutRegistrations.registry,
          environments: [
            registryEntry({
              class: 'consumer-lower',
              entra: { ...entra, teamRegistrations: false }
            })
          ]
        }
      }
      const result = validateBeta(consumer)

      expect(messages(result)).toContain(
        'federations need a team registration, which infradev does not create'
      )
      expect(result.notices).toEqual([])
    })
  })

  test('refuses the research file from a writer App: no portal path writes it', () => {
    const head = submitTeam(researchTeam())

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base,
          head,
          context,
          author: WRITER,
          operationId: researchTeam().operationId
        })
      )
    ).toEqual([
      'the research file is platform-owned: an engineer commits it, never a writer App'
    ])
  })

  test('accepts the research file from an engineer in a break-glass pull request', () => {
    const head = submitTeam(researchTeam())

    expect(
      validateTenantsChange({
        repoDir: repository.dir,
        base,
        head,
        context,
        author: 'engineer',
        labels: ['break-glass'],
        approvers: ['reviewer-one', 'reviewer-two']
      })
    ).toEqual({ environment: 'infradev', problems: [], notices: [] })
  })

  test('refuses a change that leaves the research file short of the catalogue', () => {
    const team = researchTeam()
    const head = submitTeam(
      researchTeam({
        deployments: team.deployments.slice(0, 2),
        gateway: {
          ...team.gateway,
          allowedDeployments: ['gpt-4.1-nano', 'gpt-4o']
        }
      })
    )

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base,
          head,
          context,
          author: 'engineer',
          labels: ['break-glass'],
          approvers: ['reviewer-one', 'reviewer-two']
        })
      )
    ).toEqual([
      'the catalogue offers gpt-5-nano to the research tier in infradev; add it to the research file as gpt-5-nano'
    ])
  })

  test('refuses a change outside environments/', () => {
    repository.write('.github/workflows/apply.yml', 'on: push\n')
    const head = submitTeam(alphaTeam())

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base,
          head,
          context,
          author: WRITER
        })
      )
    ).toContain('only files under environments/ may change')
  })

  test('refuses an environment missing from the registry', () => {
    const document = alphaTeam({ environment: 'qa' })
    const head = submitTeam(document)

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base,
          head,
          context,
          author: WRITER
        })
      )
    ).toEqual(['not in the registry'])
  })

  test('refuses an author who is not a writer', () => {
    const head = submitTeam(alphaTeam())

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base,
          head,
          context,
          author: 'engineer'
        })
      )
    ).toEqual([expect.stringContaining('only a registry writer App')])
  })

  test('refuses capacity that together exceeds the quota', () => {
    for (const slug of ['team-a', 'team-b', 'team-c']) {
      const team = alphaTeam({ team: { slug, serviceCode: 'ZZZ' } })
      repository.write(
        teamPath(team),
        serialise({
          ...team,
          deployments: [{ ...team.deployments[0], capacity: 4 }]
        })
      )
    }
    const head = repository.commit('chore: three teams')

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base,
          head,
          context,
          author: WRITER
        })
      )
    ).toEqual(['gpt-5-nano capacity 12 exceeds the infradev quota 10'])
  })

  test('refuses the deletion of a team file that is not removed', () => {
    const before = submitTeam(betaTeam())
    repository.remove(teamPath(betaTeam()))
    const head = repository.commit('chore: remove beta')

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base: before,
          head,
          context,
          author: WRITER
        })
      )
    ).toEqual(['a active team file is deleted only once it is removed'])
  })

  test('accepts the deletion of a removed team file', () => {
    const removed = betaTeam({
      revision: 3,
      status: 'removed',
      deployments: [],
      gateway: { ...betaTeam().gateway, allowedDeployments: [] }
    })
    delete removed.oauth
    const before = submitTeam(removed)
    repository.remove(teamPath(removed))
    const head = repository.commit('chore: remove beta')

    expect(
      validateTenantsChange({
        repoDir: repository.dir,
        base: before,
        head,
        context,
        author: WRITER
      }).problems
    ).toEqual([])
  })

  test('refuses the deletion of a team still cooling off', () => {
    const pending = betaTeam({
      revision: 2,
      status: 'pending-removal',
      removeAfter: '2099-01-01'
    })
    const before = submitTeam(pending)
    repository.remove(teamPath(pending))
    const head = repository.commit('chore: remove beta')

    expect(
      messages(
        validateTenantsChange({
          repoDir: repository.dir,
          base: before,
          head,
          context,
          author: WRITER
        })
      )
    ).toEqual([
      'a pending-removal team file is deleted only once it is removed'
    ])
  })
})

describe('validateTenantsOnMain', () => {
  test('re-validates every team file in the environment', () => {
    const head = submitTeam(alphaTeam({ revision: 0 }))

    expect(
      messages(
        validateTenantsOnMain({
          repoDir: repository.dir,
          ref: head,
          environment: 'infradev',
          context
        })
      )
    ).toEqual(['/revision must be >= 1'])
  })

  test('refuses an environment missing from the registry', () => {
    expect(
      messages(
        validateTenantsOnMain({
          repoDir: repository.dir,
          ref: base,
          environment: 'qa',
          context
        })
      )
    ).toEqual(['not in the registry'])
  })
})

describe('validatePinsChange', () => {
  const resolveTag = (tag) => (tag === 'v0.4.0' ? SHA : null)

  test('accepts the first pin for an environment', () => {
    const document = pin({ previousRelease: null })
    repository.write('environments/infradev/platform.json', serialise(document))
    const head = repository.commit('chore: pin infradev')

    expect(
      validatePinsChange({
        repoDir: repository.dir,
        base,
        head,
        context,
        author: WRITER,
        resolveTag,
        operationId: document.operationId
      }).problems
    ).toEqual([])
  })

  test('accepts a schema 2 pin staged over a schema 1 pin', () => {
    repository.write('environments/infradev/platform.json', serialise(pin()))
    const before = repository.commit('chore: pin')
    const document = pinSchema2({
      previousRelease: 'v0.4.0',
      release: 'v0.4.0',
      operationId: 'rel-v0-4-0-0000000002'
    })
    repository.write('environments/infradev/platform.json', serialise(document))
    const head = repository.commit('chore: pin settings')

    expect(
      validatePinsChange({
        repoDir: repository.dir,
        base: before,
        head,
        context,
        author: WRITER,
        resolveTag,
        operationId: document.operationId
      }).problems
    ).toEqual([])
  })

  test('refuses a staged schema 2 pin that names the wrong previousSettings', () => {
    repository.write(
      'environments/infradev/platform.json',
      serialise(pinSchema2())
    )
    const before = repository.commit('chore: pin')
    const document = pinSchema2({
      previousRelease: 'v0.4.0',
      settings: OTHER_SETTINGS_TAG,
      settingsSha: OTHER_SETTINGS_SHA,
      previousSettings: OTHER_SETTINGS_TAG,
      operationId: 'rel-v0-4-0-0000000002'
    })
    repository.write('environments/infradev/platform.json', serialise(document))
    const head = repository.commit('chore: pin settings')

    expect(
      messages(
        validatePinsChange({
          repoDir: repository.dir,
          base: before,
          head,
          context,
          author: WRITER,
          resolveTag,
          operationId: document.operationId
        })
      )
    ).toEqual([`previousSettings must be ${SETTINGS_TAG}`])
  })

  test('refuses a staged schema 2 pin that changes settingsSha under the same settings', () => {
    repository.write(
      'environments/infradev/platform.json',
      serialise(pinSchema2())
    )
    const before = repository.commit('chore: pin')
    const document = pinSchema2({
      previousRelease: 'v0.4.0',
      previousSettings: SETTINGS_TAG,
      settingsSha: OTHER_SETTINGS_SHA,
      operationId: 'rel-v0-4-0-0000000002'
    })
    repository.write('environments/infradev/platform.json', serialise(document))
    const head = repository.commit('chore: pin moved commit')

    expect(
      messages(
        validatePinsChange({
          repoDir: repository.dir,
          base: before,
          head,
          context,
          author: WRITER,
          resolveTag,
          operationId: document.operationId
        })
      )
    ).toEqual([
      `settingsSha must be ${SETTINGS_SHA} while settings stays ${SETTINGS_TAG}`
    ])
  })

  test('refuses a staged schema 1 pin over a schema 2 pin', () => {
    repository.write(
      'environments/infradev/platform.json',
      serialise(pinSchema2())
    )
    const before = repository.commit('chore: pin')
    const document = pin({
      previousRelease: 'v0.4.0',
      operationId: 'rel-v0-4-0-0000000002'
    })
    repository.write('environments/infradev/platform.json', serialise(document))
    const head = repository.commit('chore: pin back')

    expect(
      messages(
        validatePinsChange({
          repoDir: repository.dir,
          base: before,
          head,
          context,
          author: WRITER,
          resolveTag,
          operationId: document.operationId
        })
      )
    ).toEqual(['a schema 1 pin cannot replace a schema 2 pin'])
  })

  test('refuses deleting a pin', () => {
    repository.write('environments/infradev/platform.json', serialise(pin()))
    const before = repository.commit('chore: pin')
    repository.remove('environments/infradev/platform.json')
    const head = repository.commit('chore: unpin')

    expect(
      messages(
        validatePinsChange({
          repoDir: repository.dir,
          base: before,
          head,
          context,
          author: WRITER,
          resolveTag
        })
      )
    ).toEqual(['a pin is replaced, never deleted'])
  })
})

describe('validatePinOnMain', () => {
  const resolveTag = () => SHA

  test('accepts the pin on main', () => {
    repository.write('environments/infradev/platform.json', serialise(pin()))
    const head = repository.commit('chore: pin')

    expect(
      validatePinOnMain({
        repoDir: repository.dir,
        ref: head,
        environment: 'infradev',
        context,
        resolveTag
      })
    ).toEqual([])
  })

  test('refuses an environment with no pin', () => {
    expect(
      messages(
        validatePinOnMain({
          repoDir: repository.dir,
          ref: base,
          environment: 'infradev',
          context,
          resolveTag
        })
      )
    ).toEqual(['no pin exists for this environment'])
  })
})

describe('validateEnvironmentsRepo', () => {
  const validators = loadValidators(INFRA_DIR)
  let dir

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aip-environments-'))
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function writeRepo(registry, folders, global = globalParams()) {
    writeFileSync(join(dir, 'registry.json'), serialise(registry))

    if (global) {
      writeFileSync(join(dir, 'global.tfvars.json'), serialise(global))
    }

    for (const [name, params] of Object.entries(folders)) {
      mkdirSync(join(dir, 'environments', name), { recursive: true })
      if (params) {
        writeFileSync(
          join(dir, 'environments', name, 'platform.tfvars.json'),
          serialise(params)
        )
      }
    }
  }

  test('accepts the example configuration', () => {
    expect(
      validateEnvironmentsRepo({
        environmentsDir: ENVIRONMENTS_DIR,
        validators
      })
    ).toEqual([])
  })

  test('refuses example values when placeholders are rejected', () => {
    expect(
      messages(
        validateEnvironmentsRepo({
          environmentsDir: ENVIRONMENTS_DIR,
          validators,
          rejectPlaceholders: true
        })
      )
    ).toContain('/azure/apim/publisher/email is a placeholder value')
  })

  test('refuses a configuration without shared parameters', () => {
    writeRepo(
      { schemaVersion: 1, environments: [registryEntry()] },
      { infradev: environmentParams() },
      null
    )

    expect(
      messages(validateEnvironmentsRepo({ environmentsDir: dir, validators }))
    ).toEqual(['the shared parameters are missing'])
  })

  test('refuses an environment without its own keys', () => {
    writeRepo(
      { schemaVersion: 1, environments: [registryEntry()] },
      { infradev: { foundry_regions: ['swedencentral'] } }
    )

    expect(
      messages(validateEnvironmentsRepo({ environmentsDir: dir, validators }))
    ).toContain("/ must have required property 'environment'")
  })

  test('validates the effective parameters of an environment', () => {
    writeRepo(
      { schemaVersion: 1, environments: [registryEntry()] },
      {
        infradev: environmentParams({
          azure: { foundry: { regions: ['swedencentral'] } }
        })
      }
    )

    expect(
      messages(validateEnvironmentsRepo({ environmentsDir: dir, validators }))
    ).toEqual(['the first Foundry region must be uksouth'])
  })

  test('refuses a folder without a registry entry', () => {
    writeRepo(
      { schemaVersion: 1, environments: [registryEntry()] },
      { infradev: environmentParams(), qa: null }
    )

    expect(
      messages(validateEnvironmentsRepo({ environmentsDir: dir, validators }))
    ).toEqual(['not in the registry'])
  })

  test('refuses a registry entry without parameters', () => {
    writeRepo({ schemaVersion: 1, environments: [registryEntry()] }, {})

    expect(
      messages(validateEnvironmentsRepo({ environmentsDir: dir, validators }))
    ).toEqual(['every registry entry needs parameters'])
  })

  test('stops at an invalid registry', () => {
    writeRepo({ schemaVersion: 2, environments: [] }, {})

    expect(
      messages(validateEnvironmentsRepo({ environmentsDir: dir, validators }))
    ).toContain('/schemaVersion must be equal to constant')
  })
})

describe('validateCatalogue', () => {
  test('accepts the catalogue in this repository', () => {
    expect(validateCatalogue(INFRA_DIR)).toEqual([])
  })
})

describe('singleEnvironment', () => {
  test('refuses a pull request that changes two environments', () => {
    const result = singleEnvironment([
      { status: 'A', path: 'environments/infradev/a.json' },
      { status: 'A', path: 'environments/sandbox/a.json' }
    ])

    expect(result.problems).toEqual([
      {
        file: 'environments',
        message: 'one pull request changes one environment'
      }
    ])
  })

  test('refuses a pull request that changes no environment', () => {
    expect(singleEnvironment([]).problems).toEqual([
      { file: 'environments', message: 'no environment file changed' }
    ])
  })
})
