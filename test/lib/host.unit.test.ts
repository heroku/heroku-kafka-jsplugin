
import {describe, expect, it} from 'vitest'

import host from '../../src/lib/host.js'

describe('host', () => {
  it('is the default host', () => {
    expect(host()).toBe('api.data.heroku.com')
  })
})
