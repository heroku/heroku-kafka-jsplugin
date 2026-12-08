import nock from 'nock'
import {afterEach} from 'vitest'

afterEach(() => {
  nock.cleanAll()
})
