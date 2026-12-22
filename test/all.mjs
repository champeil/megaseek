// Runs every test file in one process (see the 100milionseek plugin for why
// not `node --test`): importing them runs them here and still exits
// non-zero when any test fails.
import "./quota.test.mjs";
import "./plugin.test.mjs";
