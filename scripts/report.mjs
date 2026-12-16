import { generateReport, DEFAULT_CONFIG } from '../index.js'

// Manual regeneration: node scripts/report.mjs [project-dir]
const project = process.argv[2] || process.cwd()
const result = generateReport(project, DEFAULT_CONFIG)
console.log(result.paths.html)
