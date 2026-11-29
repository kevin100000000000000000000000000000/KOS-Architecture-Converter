const state = { direction: 'intel-amd', reportText: '', configText: '' };

const $ = (id) => document.getElementById(id);

const examples = {
  'intel-amd': `// Intel-to-AMD source compatibility sample
#include <immintrin.h>

void multiplyAdd(float* a, float* b, float* c, size_t n) {
#if defined(__AVX512F__)
    for (size_t i = 0; i < n; i += 16)
        _mm512_storeu_ps(c+i, _mm512_fmadd_ps(_mm512_loadu_ps(a+i),
                                               _mm512_loadu_ps(b+i),
                                               _mm512_loadu_ps(c+i)));
#elif defined(__AVX2__)
    // Runtime feature detection should be used before this path.
    __m256 av = _mm256_loadu_ps(a);
#else
    -march=native
#endif
}

// Intel-specific inline assembly assumption:
asm volatile ("mov %eax, %eax");`,
  'amd-intel': `// AMD-to-Intel source compatibility sample
#include <intrin.h>

void simd_fast_path(float* input, size_t count) {
#ifdef __AVX2__
    __m256 values = _mm256_loadu_ps(input);
    values = _mm256_fmadd_ps(values, values, values);
    _mm256_storeu_ps(input, values);
#endif
}

-mtune=znver4
-march=znver4
-mprefer-vector-width=256
`
};

const intrinsics = [
  { pattern: /_mm512_|__AVX512|\bavx512\b/i, name: 'AVX-512', key: 'avx512', risk: 3 },
  { pattern: /_mm256_|__AVX2__|\bavx2\b/i, name: 'AVX2', key: 'avx2', risk: 2 },
  { pattern: /__AVX__|\bavx\b|_mm256_/i, name: 'AVX', key: 'avx', risk: 2 },
  { pattern: /_mm(?:[12468][0-9]*_|x|128)|__SSE(?:[234]?)__/i, name: 'SSE', key: 'sse', risk: 1 },
  { pattern: /AMX|TILELOAD|TILESTORE|tile[a-z]*|_tile/i, name: 'AMX', key: 'amx', risk: 3 }
];

function escapeHtml(value) {
  return value.replace(/[&<>'"]/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' }[char]));
}

function updateDirection() {
  const intelToAmd = state.direction === 'intel-amd';
  $('fromName').textContent = intelToAmd ? 'Intel' : 'AMD';
  $('toName').textContent = intelToAmd ? 'AMD' : 'Intel';
  $('fromIcon').textContent = intelToAmd ? 'i' : 'A';
  $('toIcon').textContent = intelToAmd ? 'A' : 'i';
  $('fromIcon').classList.toggle('amd', !intelToAmd);
  $('toIcon').classList.toggle('amd', intelToAmd);
  $('fromCard').classList.toggle('active', true);
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 2200);
}

function updateLineCount() {
  const text = $('codeInput').value;
  const count = text ? text.split('\n').length : 0;
  $('lineCount').textContent = `${count} line${count === 1 ? '' : 's'}`;
}

function analyze() {
  const code = $('codeInput').value.trim();
  if (!code) {
    $('errorMessage').textContent = 'Add C, C++, assembly source, or compiler flags before analyzing.';
    $('codeInput').focus();
    return;
  }

  $('errorMessage').textContent = '';
  const findings = [];
  let score = 100;
  let passes = 0;

  const sourceLang = /(^|\n)\s*(#include|using\s+namespace|std::|template\s*[<])/m.test(code) ? 'C/C++' : 'Source & flags';
  $('languageLabel').textContent = `${sourceLang} / Assembly`;

  const extensions = [];
  intrinsics.forEach((feature) => {
    if (feature.pattern.test(code)) {
      extensions.push(feature.name);
      const riskText = feature.risk === 3
        ? 'This instruction family may only run on processors that explicitly support it. Use a runtime feature check or a portable fallback.'
        : 'This instruction family is available in a processor-specific subset. Verify support on the destination CPU.';
      findings.push({ level: feature.risk === 3 ? 'critical' : 'warning', title: `${feature.name} instructions detected`, detail: riskText, tag: 'CPU extension' });
      score -= feature.risk === 3 ? 22 : feature.risk === 2 ? 12 : 6;
    }
  });

  const marchNative = /(^|\s)-(?:march|march)=native\b|__builtin_cpu_init|\b-msse|\bmavx|\btune=native\b/i.test(code);
  if (marchNative) {
    findings.push({ level:'critical', title:'Target-specific compiler settings detected', detail:'-march=native tunes for the machine doing the build and can emit instructions unsupported elsewhere. Build on the destination CPU or use a conservative baseline instead.', tag:'Compiler flags' });
    score -= 18;
  }

  const vendorFlags = /-mtune=(znver|znc|bdver)|-march=(znver|bdver)|-mamd|_MSC_VER.*AMD|AMD/i.test(code);
  if (vendorFlags) {
    findings.push({ level:'warning', title:'AMD-specific tuning or assumption detected', detail:'AMD tuning names and vendor assumptions should not be treated as a binary conversion barrier, but a portable build may need revision for Intel targets.', tag:'Vendor assumption' });
    score -= 10;
  }

  const intelFlags = /-mtune=(skylake|cascadelake|icelake|tigerlake|alderlake|raptorlake)|-march=(skylake|cascadelake|icelake|tigerlake|alderlake|raptorlake)|#pragma\s+intel|\bintel[_-]?specific\b/i.test(code);
  if (intelFlags) {
    findings.push({ level:'warning', title:'Intel-specific tuning or assumption detected', detail:'Intel microarchitecture flags tune code for a CPU family. They are not Intel-only syntax, but portable targets should use a baseline such as x86-64-v2 or feature-based dispatch.', tag:'Vendor assumption' });
    score -= 10;
  }

  if (/\basm\s*(volatile)?\s*[{("]|\.intel_syntax|\[eax\]|\b[eabcd]x\b/i.test(code)) {
    findings.push({ level:'critical', title:'Architecture-dependent assembly detected', detail:'Inline assembly may use a specific syntax, calling convention, or register set. Verify the syntax and ABI rather than assuming it is portable.', tag:'Assembly' });
    score -= 18;
  }

  if (/\bx86\b|i[3-6]86|x86_64|amd64|ia32/i.test(code) && !/ARM|AArch64|RISC-V/i.test(code)) {
    passes++;
    findings.push({ level:'success', title:'x86-64 source assumption is shared', detail:'Intel and mainstream AMD desktop processors commonly support x86-64. Ordinary C/C++ and standard ABI code can often compile for either brand.', tag:'Architecture' });
  }

  if (/(-O[0-3gs]|-flto|-fPIC|-fno-omit-frame-pointer|-std=(c|gnu|c\+\+)\S+)/i.test(code)) {
    passes++;
  }

  const hasVector = /AVX|SSE|AMX|_mm[0-9_]/i.test(code);
  if (hasVector) {
    findings.push({ level:'warning', title:'Runtime CPU feature detection recommended', detail:'Dispatch scalar or lower-vector fallback code with CPUID detection (and OS save/restore support), especially for AVX-512 and AMX.', tag:'Recommendation' });
  } else {
    findings.push({ level:'success', title:'No specialized SIMD/AMX intrinsics detected', detail:'The source appears portable across Intel and AMD x86-64 desktop processors unless it contains omitted target-specific assembly or flags.', tag:'Scan result' });
    passes++;
  }

  if (!marchNative && !vendorFlags && !intelFlags && !hasVector && !findings.some(f => f.level === 'critical')) {
    passes++;
    findings.push({ level:'success', title:'No obvious brand incompatibility found', detail:'A clean rescan is still recommended after adding build flags or alternate platform files.', tag:'Compatibility' });
  }

  score = Math.max(0, Math.min(100, score));
  renderReport(score, findings, passes);
}

function renderReport(score, findings, passes) {
  $('emptyReport').classList.add('hidden');
  $('reportResults').classList.remove('hidden');

  const critical = findings.filter(f => f.level === 'critical').length;
  const warnings = findings.filter(f => f.level === 'warning').length;
  $('scoreValue').textContent = score;
  $('criticalCount').textContent = critical;
  $('warningCount').textContent = warnings;
  $('passCount').textContent = passes;

  const status = $('reportStatus');
  status.className = 'report-status ' + (critical ? 'critical' : warnings ? 'warning' : 'ready');
  status.textContent = critical ? 'ATTENTION REQUIRED' : warnings ? 'REVIEW SUGGESTED' : 'COMPATIBLE';

  $('findingList').innerHTML = findings.map((finding) => `
    <div class="finding ${finding.level}">
      <div class="finding-head"><h3>${escapeHtml(finding.title)}</h3><span class="finding-tag">${escapeHtml(finding.tag)}</span></div>
      <p>${escapeHtml(finding.detail)}</p>
    </div>`).join('');

  const config = `# Portable x86-64 baseline (GCC / Clang)
-march=x86-64-v2
-mtune=generic
-fno-fast-math

# Dispatch AVX, AVX2, AVX-512, or AMX code at runtime
# Keep a scalar/SSE fallback and check OS + CPU feature support.

# Rebuild source, libraries, and dependencies for x86-64.
# Do not use -march=native for a distributable binary.

# Intel or AMD microarchitecture:
# Both directions use the same x86-64 instruction family.`;
  $('configOutput').textContent = config;

  state.configText = config;
  state.reportText = `KOS Architecture Converter — Compatibility Report
Direction: ${$('fromName').textContent} to ${$('toName').textContent}
Compatibility score: ${score}/100
Critical: ${critical}  Warnings: ${warnings}  Passed: ${passes}

${findings.map(f => `[${f.level.toUpperUpperCase()}] ${f.title}\n${f.detail}`).join('\n\n')}

Suggested build configuration:
${config}

Note: Intel and AMD mainstream desktop processors both use x86-64. This tool analyzes source code and compiler flags; it does not convert executable binaries.`;
}

function clearAll() {
  $('codeInput').value = '';
  updateLineCount();
  $('errorMessage').textContent = '';
  $('reportResults').classList.add('hidden');
  $('emptyReport').classList.remove('hidden');
  $('reportStatus').className = 'report-status idle';
  $('reportStatus').textContent = 'AWAITING INPUT';
  state.reportText = '';
  showToast('Editor cleared');
}

$('swapBtn').addEventListener('click', () => {
  state.direction = state.direction === 'intel-amd' ? 'amd-intel' : 'intel-amd';
  updateDirection();
  if ($('codeInput').value.trim()) analyze();
  showToast(`Switched to ${$('fromName').textContent} → ${$('toName').textContent}`);
});

$('exampleBtn').addEventListener('click', () => {
  $('codeInput').value = examples[state.direction];
  updateLineCount();
  $('errorMessage').textContent = '';
  showToast('Sample loaded');
  $('codeInput').focus();
});

$('analyzeBtn').addEventListener('click', analyze);
$('clearBtn').addEventListener('click', clearAll);
$('codeInput').addEventListener('input', updateLineCount);

$('copyConfigBtn').addEventListener('click', async () => {
  if (!state.configText) return;
  try { await navigator.clipboard.writeText(state.configText); showToast('Configuration copied'); }
  catch { showToast('Clipboard access unavailable'); }
});

$('copyReportBtn').addEventListener('click', async () => {
  if (!state.reportText) return;
  try { await navigator.clipboard.writeText(state.reportText); showToast('Report copied'); }
  catch { showToast('Clipboard access unavailable'); }
});

$('downloadReportBtn').addEventListener('click', () => {
  if (!state.reportText) return;
  const blob = new Blob([state.reportText], { type:'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `KOS-${$('fromName').textContent}-to-${$('toName').textContent}-compatibility.txt`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  showToast('Report downloaded');
});

updateDirection();
updateLineCount();
