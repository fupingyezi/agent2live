import type { AboutService } from './routes'

export function createAboutService(input: {
  dataDir: string
  appVersion?: string
}): AboutService {
  return {
    async get() {
      return {
        appName: 'agent2live',
        appVersion: input.appVersion ?? process.env.npm_package_version ?? '0.1.0',
        runtime: {
          node: process.versions.node,
          electron: process.versions.electron ?? null
        },
        dataDirectory: input.dataDir,
        licenses: [
          {
            name: 'Open source licenses',
            url: 'https://github.com/'
          }
        ]
      }
    }
  }
}
