import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

// The broker's Win32 calls on real processes, one by one, so a wrong binding shows which call it is (the end-to-end
// tests in process-jobs.test.ts only show that a CLI was not taken or not stopped).
test(
  "Windows: the broker's Win32 calls identify, group and end a real process and the child it starts",
  { skip: process.platform !== 'win32' && 'Win32 job objects', timeout: 60_000 },
  async () => {
    const { win32Jobs } = await import('../src/server/platform/job-broker-win32.ts');
    const api = win32Jobs();
    // A process that starts a detached child of its own shortly after it is taken, and reports that child's id.
    const source = `setTimeout(() => {
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
      console.log(child.pid);
    }, 1500);
    setInterval(() => {}, 1000);`;
    const before = Date.now();
    const leader = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const after = Date.now();
    const exited = once(leader, 'exit');
    // Held to the end: an id cannot go to another process while a handle to it is open, and the cleanup below ends
    // what is left through the job, never by id.
    const handles: unknown[] = [];
    let job: unknown;
    try {
      const handle = api.openProcess(leader.pid!);
      handles.push(handle);
      assert.ok(handle, 'OpenProcess');
      const created = api.creationTime(handle);
      assert.ok(
        created !== undefined && created >= before - 32 && created <= after + 32,
        `GetProcessTimes: created ${created}, spawn ${before}..${after}`,
      );
      assert.equal(api.imageName(handle)?.toLowerCase(), process.execPath.toLowerCase(), 'QueryFullProcessImageNameW');
      const listed = api.processes();
      assert.ok(listed.length > 10, `Toolhelp listed ${listed.length} processes`);
      assert.equal(listed.find((entry) => entry.pid === leader.pid)?.parent, process.pid, 'Toolhelp parent');
      job = api.createJob();
      assert.ok(job, 'CreateJobObjectW + SetInformationJobObject');
      assert.equal(api.inJob(handle, job), false, 'IsProcessInJob before');
      assert.equal(api.assign(job, handle), true, 'AssignProcessToJobObject');
      assert.equal(api.inJob(handle, job), true, 'IsProcessInJob after');
      assert.equal(api.active(job), 1, 'QueryInformationJobObject');
      // Started after the assignment, detached: it joins the job all the same.
      const [line] = await once(leader.stdout, 'data');
      const child = api.openProcess(Number(String(line).trim()));
      handles.push(child);
      assert.ok(child, 'OpenProcess (child)');
      assert.equal(api.inJob(child, job), true, 'the child is in the job');
      assert.equal(api.active(job), 2);
      assert.equal(api.terminate(job), true, 'TerminateJobObject');
      const deadline = Date.now() + 5000;
      while (api.active(job) !== 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 20));
      assert.equal(api.active(job), 0, 'the job is empty');
      await exited;
      assert.equal(leader.exitCode, 1, 'ended by the job (exit code 1)');
    } finally {
      if (job) api.terminate(job);
      if (leader.exitCode === null && leader.signalCode === null) leader.kill();
      for (const handle of [...handles, job]) if (handle) api.close(handle);
    }
  },
);
