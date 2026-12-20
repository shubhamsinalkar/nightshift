# Cobbler: Proof by Morning

A small team of AI agents that works overnight, unattended, fixing SonarQube
issues in a real repo. Every fix is checked with a **differential check** (old
code vs. new code on 2,000 inputs) and kept only if it passes the tests, the
differential check and the SonarQube PR quality gate. In the morning Cobbler
writes an honest report.

> Status: skeleton (M1). See [SPEC.md](SPEC.md) for the full build spec.

## Quick start

```powershell
npm install
Copy-Item .env.example .env   # then fill in the keys
npm run check                 # tsc --noEmit + vitest run
```

## License

MIT, see [LICENSE](LICENSE).
