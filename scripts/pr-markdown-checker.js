// Postman Pre-request Script or Test Script
// This script fetches PR data from Bitbucket Cloud API and generates CSV
// Postman Test Script for Bitbucket PR Markdown Link Checker
// This script checks for broken relative links in markdown files within a PR

// ============ CONFIGURATION ============
const WORKSPACE = "lla-dev";
const REPO_SLUG = "tmf677";  // Can be overridden by collection variable
const PR_NUMBER = 28;                // Can be overridden by collection variable
const COMMENT_FLAG = true;            // Set to false to only log, not comment
const auth = await pm.vault.get("bitbucket-token");


// Use collection/environment variables if available
const workspace = pm.variables.get("workspace") || WORKSPACE;
const repoSlug = pm.variables.get("repoSlug") || REPO_SLUG;
const prNumber = pm.variables.get("prNumber") || PR_NUMBER;
const shouldComment = pm.variables.get("commentFlag") !== undefined
    ? pm.variables.get("commentFlag") === "true" || pm.variables.get("commentFlag") === true
    : COMMENT_FLAG;

// ============ HELPER FUNCTIONS ============

// Cache for PR details to avoid multiple calls
let prDetailsCache = null;

// Fetch PR details once and cache
async function getPRDetails(prNumber) {
    if (prDetailsCache) {
        return prDetailsCache;
    }

    const prUrl = `https://api.bitbucket.org/2.0/repositories/${workspace}/${repoSlug}/pullrequests/${prNumber}`;

    const prResponse = await pm.sendRequest({
        url: prUrl,
        method: 'GET',
        header: {
            'Authorization': `Basic ${auth}`,
            'Accept': 'application/json'
        }
    });

    prDetailsCache = prResponse.json();
    return prDetailsCache;
}

// Fetch all files changed in the PR
async function fetchPRDiff(prNumber) {
    const url = `https://api.bitbucket.org/2.0/repositories/${workspace}/${repoSlug}/pullrequests/${prNumber}/diffstat`;

    let allFiles = [];
    let nextUrl = url;

    while (nextUrl) {
        const response = await pm.sendRequest({
            url: nextUrl,
            method: 'GET',
            header: {
                'Authorization': `Basic ${auth}`,
                'Accept': 'application/json'
            }
        });

        const data = response.json();
        allFiles = allFiles.concat(data.values || []);
        nextUrl = data.next || null;
    }

    return allFiles;
}

// Fetch file content using the href from diffstat
async function fetchFileContent(fileHref) {
    const response = await pm.sendRequest({
        url: fileHref,
        method: 'GET',
        header: {
            'Authorization': `Basic ${auth}`,
            'Accept': 'text/plain'
        }
    });

    return response.text();
}

// Check if a file or directory exists in the repository
async function checkFileExists(filePath, prDetails) {
    try {
        const sourceBranchName = prDetails.source.branch.name;
        const commitHash = prDetails.source.commit.hash;

        // Clean up the file path - remove leading and trailing slashes
        let cleanPath = filePath;
        if (cleanPath.startsWith('/')) {
            cleanPath = cleanPath.substring(1);
        }
        if (cleanPath.endsWith('/')) {
            cleanPath = cleanPath.slice(0, -1);
        }

        // Use commit hash instead of branch name for more reliable lookups
        let fileUrl = `https://api.bitbucket.org/2.0/repositories/${workspace}/${repoSlug}/src/${commitHash}/${cleanPath}`;

        let response = await pm.sendRequest({
            url: fileUrl,
            method: 'GET',
            header: {
                'Authorization': `Basic ${auth}`,
                'Accept': 'application/json'
            }
        });

        // If it's a 200, it exists (either file or directory)
        if (response.code === 200) {
            return {
                exists: true,
                statusCode: response.code,
                url: fileUrl,
                type: 'file or directory'
            };
        }

        // If original path ended with /, or if we got 404, try checking for common index files
        if (filePath.endsWith('/') || response.code === 404) {
            const indexFiles = ['README.md', 'index.md', 'index.html'];

            for (const indexFile of indexFiles) {
                const indexUrl = `https://api.bitbucket.org/2.0/repositories/${workspace}/${repoSlug}/src/${commitHash}/${cleanPath}/${indexFile}`;

                const indexResponse = await pm.sendRequest({
                    url: indexUrl,
                    method: 'GET',
                    header: {
                        'Authorization': `Basic ${auth}`,
                        'Accept': 'application/json'
                    }
                });

                if (indexResponse.code === 200) {
                    return {
                        exists: true,
                        statusCode: indexResponse.code,
                        url: indexUrl,
                        type: `directory with ${indexFile}`
                    };
                }
            }
        }

        return {
            exists: false,
            statusCode: response.code,
            url: fileUrl,
            type: 'not found'
        };
    } catch (error) {
        return {
            exists: false,
            statusCode: error.code || 500,
            url: filePath,
            error: error.message,
            type: 'error'
        };
    }
}

// Extract relative links from markdown content
function extractRelativeLinks(content, currentFilePath) {
    const links = [];

    // Match markdown links: [text](url)
    const markdownLinkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;

    // Match HTML links: <a href="url">
    const htmlLinkRegex = /<a\s+(?:[^>]*?\s+)?href="([^"]*)"/gi;

    const lines = content.split('\n');

    lines.forEach((line, index) => {
        const lineNumber = index + 1;

        // Check markdown links
        let match;
        while ((match = markdownLinkRegex.exec(line)) !== null) {
            const linkText = match[1];
            const linkUrl = match[2];

            // Skip external links (http/https), anchors, and mailto
            if (!linkUrl.startsWith('http://') &&
                !linkUrl.startsWith('https://') &&
                !linkUrl.startsWith('#') &&
                !linkUrl.startsWith('mailto:')) {

                // Remove anchor from URL
                const urlWithoutAnchor = linkUrl.split('#')[0];

                if (urlWithoutAnchor) {
                    links.push({
                        text: linkText,
                        url: linkUrl,
                        urlWithoutAnchor: urlWithoutAnchor,
                        lineNumber: lineNumber,
                        lineContent: line.trim()
                    });
                }
            }
        }

        // Check HTML links
        htmlLinkRegex.lastIndex = 0;
        while ((match = htmlLinkRegex.exec(line)) !== null) {
            const linkUrl = match[1];

            if (!linkUrl.startsWith('http://') &&
                !linkUrl.startsWith('https://') &&
                !linkUrl.startsWith('#') &&
                !linkUrl.startsWith('mailto:')) {

                const urlWithoutAnchor = linkUrl.split('#')[0];

                if (urlWithoutAnchor) {
                    links.push({
                        text: 'HTML Link',
                        url: linkUrl,
                        urlWithoutAnchor: urlWithoutAnchor,
                        lineNumber: lineNumber,
                        lineContent: line.trim()
                    });
                }
            }
        }
    });

    return links;
}

// Check for code blocks without syntax highlighting
function checkCodeBlockSyntax(content) {
    const issues = [];
    const lines = content.split('\n');
    let inCodeBlock = false;
    let codeBlockStartLine = 0;

    lines.forEach((line, index) => {
        const lineNumber = index + 1;

        if (line.trim().startsWith('```')) {
            if (!inCodeBlock) {
                // Starting a code block
                inCodeBlock = true;
                codeBlockStartLine = lineNumber;

                // Check if syntax is specified (anything after ```)
                const syntax = line.trim().substring(3).trim();
                if (!syntax) {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: 'Code block without syntax highlighting specified',
                        severity: 'warning'
                    });
                }
            } else {
                // Ending a code block
                inCodeBlock = false;
            }
        }
    });

    return issues;
}

// Check for hardcoded credentials in markdown
function checkHardcodedCredentials(content, filePath) {
    const issues = [];
    const lines = content.split('\n');
    const isPostmanCollection = filePath.includes('postman/') && filePath.endsWith('postman_collection.json');

    lines.forEach((line, index) => {
        const lineNumber = index + 1;

        if (isPostmanCollection) {
            // Check Postman collection files
            // client_id and client_secret must be {{vault:client_id}} and {{vault:client_secret}}
            if (line.includes('client_id') && !line.includes('{{vault:client_id}}')) {
                const match = line.match(/client_id["']?\s*[:=]\s*["']?([^"',}\s]+)/);
                if (match && match[1] !== '{{vault:client_id}}') {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: `client_id must be {{vault:client_id}} in Postman collection files`,
                        severity: 'error'
                    });
                }
            }

            if (line.includes('client_secret') && !line.includes('{{vault:client_secret}}')) {
                const match = line.match(/client_secret["']?\s*[:=]\s*["']?([^"',}\s]+)/);
                if (match && match[1] !== '{{vault:client_secret}}') {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: `client_secret must be {{vault:client_secret}} in Postman collection files`,
                        severity: 'error'
                    });
                }
            }

            // Check X-Correlation-ID must be {{$guid}}
            if (line.includes('X-Correlation-ID')) {
                const match = line.match(/X-Correlation-ID["']?\s*[:=]\s*["']?([^"',}\s]+)/);
                if (match && match[1] !== '{{$guid}}') {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: `X-Correlation-ID must be {{$guid}} in Postman collection files`,
                        severity: 'error'
                    });
                }
            }
        } else {
            // Check markdown files with cURL commands
            // Real credentials are 32 characters, must be dummy values
            if (line.includes('client_id')) {
                const match = line.match(/client_id[=:]\s*([a-zA-Z0-9_-]{32,})/);
                if (match) {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: `Potential real client_id detected (32+ characters). Use dummy values in documentation.`,
                        severity: 'error'
                    });
                }
            }

            if (line.includes('client_secret')) {
                const match = line.match(/client_secret[=:]\s*([a-zA-Z0-9_-]{32,})/);
                if (match) {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: `Potential real client_secret detected (32+ characters). Use dummy values in documentation.`,
                        severity: 'error'
                    });
                }
            }

            // Check X-Correlation-ID must be {guid} placeholder in cURL
            if (line.includes('X-Correlation-ID') && line.toLowerCase().includes('curl')) {
                if (!line.includes('{guid}')) {
                    issues.push({
                        lineNumber: lineNumber,
                        lineContent: line.trim(),
                        issue: `X-Correlation-ID in cURL should use placeholder {guid}`,
                        severity: 'error'
                    });
                }
            }
        }
    });

    return issues;
}

// Check for [toc] instead of [TOC]
function checkTOCCase(content) {
    const issues = [];
    const lines = content.split('\n');

    lines.forEach((line, index) => {
        const lineNumber = index + 1;

        if (line.includes('[toc]')) {
            issues.push({
                lineNumber: lineNumber,
                lineContent: line.trim(),
                issue: 'Found [toc] - should be [TOC] (uppercase)',
                severity: 'error'
            });
        }
    });

    return issues;
}

// Check mermaid sequence diagram arrows under "Process sequence diagram" sections.
// Return paths indicating HTTP response codes (e.g. 200, 201, 400, 500) must use
// dotted lines (-->> or --x) instead of solid lines (->> or -x).
//
// Valid (dotted) examples:
//   biz-->>-Client:201
//   biz-->>Client: 400
//   biz--x-Client: 500
//
// Invalid (solid) examples that will be flagged:
//   biz->>Client: 400    ← should be biz-->>Client: 400
//   biz->>-Client: 201   ← should be biz-->>-Client: 201
//   biz-xClient: 500     ← should be biz--xClient: 500
function checkMermaidDiagramArrows(content) {
    const issues = [];
    const lines = content.split('\n');
    let inProcessSequenceSection = false;
    let processSequenceHeadingLevel = 0;
    let inMermaidBlock = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNumber = i + 1;

        // Check if we're entering a "Process sequence diagram" section
        const headingMatch = line.match(/^(#+)\s+Process\s+sequence\s+diagram/i);
        if (headingMatch) {
            inProcessSequenceSection = true;
            processSequenceHeadingLevel = headingMatch[1].length;
            continue;
        }

        // Exit section if we hit another heading of same or higher level (fewer or equal #)
        if (inProcessSequenceSection) {
            const otherHeadingMatch = line.match(/^(#+)\s+/);
            if (otherHeadingMatch && otherHeadingMatch[1].length <= processSequenceHeadingLevel) {
                inProcessSequenceSection = false;
                inMermaidBlock = false;
                continue;
            }
        }

        if (inProcessSequenceSection) {
            // Detect mermaid code block start
            if (line.trim().startsWith('```mermaid')) {
                inMermaidBlock = true;
                continue;
            }

            // Detect code block end
            if (inMermaidBlock && line.trim() === '```') {
                inMermaidBlock = false;
                continue;
            }

            // Check lines inside mermaid block for solid arrows with HTTP response codes
            if (inMermaidBlock) {
                // Check if the line contains an HTTP response code (3-digit: 1xx–5xx)
                const hasHttpCode = /\b[1-5]\d{2}\b/.test(line);

                if (hasHttpCode) {
                    // Detect solid arrows that should be dotted:
                    // ->> (solid arrow): a non-dash character followed by ->>
                    //   This correctly excludes -->> because the char before ->> would be '-'
                    // -x (solid cross): a non-dash character followed by -x
                    //   This correctly excludes --x because the char before -x would be '-'
                    const hasSolidArrow = /[^-]->>/.test(line);
                    const hasSolidCross = /[^-]-x/.test(line);

                    if (hasSolidArrow || hasSolidCross) {
                        const arrowType = hasSolidArrow ? '->>' : '-x';
                        const dottedType = hasSolidArrow ? '-->>' : '--x';

                        issues.push({
                            lineNumber: lineNumber,
                            lineContent: line.trim(),
                            issue: `Return path with HTTP response code must use dotted line (${dottedType}) instead of solid line (${arrowType})`,
                            severity: 'error'
                        });
                    }
                }
            }
        }
    }

    return issues;
}

// Extract use case table entries
function extractUseCaseTable(content) {
    const useCases = [];
    const lines = content.split('\n');
    let inUseCaseSection = false;
    let inTable = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNumber = i + 1;

        // Check if we're in the Use Cases section
        if (line.match(/^##\s+Use\s*Cases/i)) {
            inUseCaseSection = true;
            continue;
        }

        // Exit Use Cases section if we hit another h2 header
        if (inUseCaseSection && line.match(/^##\s+/)) {
            inUseCaseSection = false;
            inTable = false;
            continue;
        }

        // Detect table header separator
        if (inUseCaseSection && line.match(/^\|[\s-:|]+\|/)) {
            inTable = true;
            continue;
        }

        // Process table rows in Use Cases section
        if (inUseCaseSection && inTable && line.trim().startsWith('|')) {
            // Match pattern: | [number](path) | description |
            const match = line.match(/\|\s*\[(\d+)\]\(([^)]+)\)\s*\|/);
            if (match) {
                const caseNumber = parseInt(match[1]);
                const casePath = match[2];

                useCases.push({
                    lineNumber: lineNumber,
                    lineContent: line.trim(),
                    caseNumber: caseNumber,
                    casePath: casePath
                });
            }
        }
    }

    return useCases;
}

// Validate use case numbering matches linked file
async function validateUseCaseNumbering(useCases, currentFilePath, prDetails) {
    const issues = [];

    for (const useCase of useCases) {
        // Resolve the path to the use case file
        const resolvedPath = resolveRelativePath(currentFilePath, useCase.casePath);

        try {
            // Try to fetch the file content
            const commitHash = prDetails.source.commit.hash;
            let cleanPath = resolvedPath.startsWith('/') ? resolvedPath.substring(1) : resolvedPath;
            const fileUrl = `https://api.bitbucket.org/2.0/repositories/${workspace}/${repoSlug}/src/${commitHash}/${cleanPath}`;

            const response = await pm.sendRequest({
                url: fileUrl,
                method: 'GET',
                header: {
                    'Authorization': `Basic ${auth}`,
                    'Accept': 'text/plain'
                }
            });

            if (response.code === 200) {
                const fileContent = response.text();
                const firstLine = fileContent.split('\n')[0].trim();

                // Check if first line matches pattern: # CASE <number>
                const match = firstLine.match(/^#\s*CASE\s+(\d+)/i);

                if (match) {
                    const fileNumber = parseInt(match[1]);

                    if (fileNumber !== useCase.caseNumber) {
                        issues.push({
                            lineNumber: useCase.lineNumber,
                            lineContent: useCase.lineContent,
                            issue: `Use case number mismatch: table shows [${useCase.caseNumber}] but linked file starts with "CASE ${fileNumber}"`,
                            severity: 'error',
                            casePath: useCase.casePath
                        });
                    }
                } else {
                    issues.push({
                        lineNumber: useCase.lineNumber,
                        lineContent: useCase.lineContent,
                        issue: `Linked file does not start with "# CASE <number>" pattern. First line: "${firstLine.substring(0, 50)}..."`,
                        severity: 'error',
                        casePath: useCase.casePath
                    });
                }
            } else {
                issues.push({
                    lineNumber: useCase.lineNumber,
                    lineContent: useCase.lineContent,
                    issue: `Could not access linked use case file: ${useCase.casePath} (Status: ${response.code})`,
                    severity: 'error',
                    casePath: useCase.casePath
                });
            }
        } catch (error) {
            issues.push({
                lineNumber: useCase.lineNumber,
                lineContent: useCase.lineContent,
                issue: `Error checking use case file: ${error.message}`,
                severity: 'error',
                casePath: useCase.casePath
            });
        }
    }

    return issues;
}

// Resolve relative path based on current file location
function resolveRelativePath(currentFilePath, relativePath) {
    const currentDir = currentFilePath.substring(0, currentFilePath.lastIndexOf('/'));

    // Handle different relative path formats
    if (relativePath.startsWith('./')) {
        // Same directory
        return currentDir + '/' + relativePath.substring(2);
    } else if (relativePath.startsWith('../')) {
        // Parent directory
        let path = currentDir;
        let relPath = relativePath;

        while (relPath.startsWith('../')) {
            path = path.substring(0, path.lastIndexOf('/'));
            relPath = relPath.substring(3);
        }

        return path + '/' + relPath;
    } else if (relativePath.startsWith('/')) {
        // Root relative
        return relativePath.substring(1);
    } else {
        // Relative to current directory
        return currentDir + '/' + relativePath;
    }
}

// Add inline comment to PR
async function addInlineComment(prNumber, filePath, lineNumber, message) {
    const url = `https://api.bitbucket.org/2.0/repositories/${workspace}/${repoSlug}/pullrequests/${prNumber}/comments`;

    const response = await pm.sendRequest({
        url: url,
        method: 'POST',
        header: {
            'Authorization': `Basic ${auth}`,
            'Content-Type': 'application/json'
        },
        body: {
            mode: 'raw',
            raw: JSON.stringify({
                content: {
                    raw: message
                },
                inline: {
                    path: filePath,
                    to: lineNumber
                }
            })
        }
    });

    return response;
}

// ============ MAIN EXECUTION ============

(async () => {
    try {
        console.log("============================================");
        console.log("Bitbucket PR Markdown Link Checker");
        console.log("============================================");
        console.log(`Workspace: ${workspace}`);
        console.log(`Repository: ${repoSlug}`);
        console.log(`PR Number: ${prNumber}`);
        console.log(`Comment on broken links: ${shouldComment}`);
        console.log("============================================\n");

        // Step 1: Fetch PR details once
        console.log("Fetching PR details...");
        const prDetails = await getPRDetails(prNumber);
        console.log(`Source branch: ${prDetails.source.branch.name}\n`);

        // Step 2: Fetch all changed files in the PR
        console.log("Fetching changed files in PR...");
        const changedFiles = await fetchPRDiff(prNumber);

        // Filter for markdown files
        const markdownFiles = changedFiles.filter(file => {
            const path = file.new?.path || file.old?.path || '';
            return path.endsWith('.md') || path.endsWith('.markdown');
        });

        console.log(`Found ${markdownFiles.length} markdown file(s) to check.\n`);

        if (markdownFiles.length === 0) {
            console.log("No markdown files found in this PR.");
            return;
        }

        const brokenLinks = [];
        const allIssues = [];

        // Step 3: Process each markdown file
        for (const file of markdownFiles) {
            const filePath = file.new?.path || file.old?.path;
            const fileHref = file.new?.links?.self?.href || file.old?.links?.self?.href;

            console.log(`\n--- Checking file: ${filePath} ---`);

            if (!fileHref) {
                console.log(`  ⚠️ No file href available, skipping...`);
                continue;
            }

            try {
                // Fetch file content using href
                const content = await fetchFileContent(fileHref);

                // Run all validation checks
                console.log(`Running validation checks...`);

                // 1. Check code block syntax
                const codeBlockIssues = checkCodeBlockSyntax(content);
                if (codeBlockIssues.length > 0) {
                    console.log(`  Found ${codeBlockIssues.length} code block syntax issue(s)`);
                    codeBlockIssues.forEach(issue => {
                        issue.file = filePath;
                        issue.type = 'code_syntax';
                        allIssues.push(issue);
                    });
                }

                // 2. Check for hardcoded credentials
                const credentialIssues = checkHardcodedCredentials(content, filePath);
                if (credentialIssues.length > 0) {
                    console.log(`  Found ${credentialIssues.length} credential issue(s)`);
                    credentialIssues.forEach(issue => {
                        issue.file = filePath;
                        issue.type = 'credentials';
                        allIssues.push(issue);
                    });
                }

                // 3. Check for [toc] instead of [TOC]
                const tocIssues = checkTOCCase(content);
                if (tocIssues.length > 0) {
                    console.log(`  Found ${tocIssues.length} TOC case issue(s)`);
                    tocIssues.forEach(issue => {
                        issue.file = filePath;
                        issue.type = 'toc_case';
                        allIssues.push(issue);
                    });
                }

                // 4. Check use case table numbering
                const useCases = extractUseCaseTable(content);
                if (useCases.length > 0) {
                    console.log(`  Found ${useCases.length} use case(s) in table, validating...`);
                    const useCaseIssues = await validateUseCaseNumbering(useCases, filePath, prDetails);
                    if (useCaseIssues.length > 0) {
                        console.log(`  Found ${useCaseIssues.length} use case numbering issue(s)`);
                        useCaseIssues.forEach(issue => {
                            issue.file = filePath;
                            issue.type = 'use_case_numbering';
                            allIssues.push(issue);
                        });
                    } else {
                        console.log(`  ✅ All use case numbers match their linked files`);
                    }
                }

                // 5. Check mermaid diagram arrows in "Process sequence diagram" sections
                const mermaidIssues = checkMermaidDiagramArrows(content);
                if (mermaidIssues.length > 0) {
                    console.log(`  Found ${mermaidIssues.length} mermaid diagram arrow issue(s)`);
                    mermaidIssues.forEach(issue => {
                        issue.file = filePath;
                        issue.type = 'mermaid_arrows';
                        allIssues.push(issue);
                    });
                } else {
                    console.log(`  ✅ Mermaid diagram arrows OK (return paths use dotted lines)`);
                }

                // 6. Extract and check relative links
                const links = extractRelativeLinks(content, filePath);
                console.log(`Found ${links.length} relative link(s) in this file.`);

                // Check each link
                for (const link of links) {
                    const resolvedPath = resolveRelativePath(filePath, link.urlWithoutAnchor);
                    console.log(`  Checking: ${link.url} (line ${link.lineNumber})`);
                    console.log(`    Resolved to: ${resolvedPath}`);

                    const checkResult = await checkFileExists(resolvedPath, prDetails);

                    if (!checkResult.exists) {
                        console.log(`    ❌ BROKEN LINK - Status: ${checkResult.statusCode} (${checkResult.type})`);

                        const brokenLink = {
                            file: filePath,
                            lineNumber: link.lineNumber,
                            lineContent: link.lineContent,
                            originalLink: link.url,
                            resolvedPath: resolvedPath,
                            statusCode: checkResult.statusCode,
                            checkUrl: checkResult.url,
                            type: checkResult.type
                        };

                        brokenLinks.push(brokenLink);

                        // Add comment if flag is enabled
                        if (shouldComment) {
                            const commentMessage = `🔗 **Broken Link Detected**\n\n` +
                                `- **Original Link:** \`${link.url}\`\n` +
                                `- **Resolved Path:** \`${resolvedPath}\`\n` +
                                `- **Check URL:** ${checkResult.url}\n` +
                                `- **Status Code:** ${checkResult.statusCode}\n` +
                                `- **Type:** ${checkResult.type}\n\n` +
                                `Please verify this link and update it if necessary.`;

                            await addInlineComment(prNumber, filePath, link.lineNumber, commentMessage);
                            console.log(`    💬 Comment added to line ${link.lineNumber}`);
                        }
                    } else {
                        console.log(`    ✅ Link OK (${checkResult.type})`);
                    }
                }
            } catch (error) {
                console.error(`Error processing file ${filePath}:`, error.message);
            }
        }

        // Add comments for all issues if flag is enabled
        if (shouldComment && allIssues.length > 0) {
            console.log("\n--- Adding comments for validation issues ---");
            for (const issue of allIssues) {
                let commentMessage = '';
                let icon = issue.severity === 'error' ? '❌' : '⚠️';

                if (issue.type === 'code_syntax') {
                    commentMessage = `${icon} **Code Block Missing Syntax**\n\nPlease specify the language for syntax highlighting (e.g., \`\`\`javascript, \`\`\`json, \`\`\`bash)`;
                } else if (issue.type === 'credentials') {
                    commentMessage = `❌ **Security Issue: Hardcoded Credentials**\n\n${issue.issue}`;
                } else if (issue.type === 'toc_case') {
                    commentMessage = `❌ **TOC Case Error**\n\nUse [TOC] (uppercase) instead of [toc]`;
                } else if (issue.type === 'use_case_numbering') {
                    commentMessage = `❌ **Use Case Number Mismatch**\n\n${issue.issue}\n\n**Linked file:** \`${issue.casePath}\``;
                } else if (issue.type === 'mermaid_arrows') {
                    commentMessage = `❌ **Mermaid Diagram: Solid Arrow on Return Path**\n\n${issue.issue}\n\nReturn paths with HTTP response codes must use **dotted lines** (\`-->>\` or \`--x\`) to distinguish them from request paths.\n\n**Examples of correct usage:**\n- \`biz-->>-Client:201\`\n- \`biz-->>Client: 400\`\n- \`biz--x-Client: 500\``;
                }

                try {
                    await addInlineComment(prNumber, issue.file, issue.lineNumber, commentMessage);
                    console.log(`  💬 Comment added to ${issue.file}:${issue.lineNumber}`);
                } catch (error) {
                    console.error(`  Failed to add comment: ${error.message}`);
                }
            }
        }

        // Summary
        console.log("\n============================================");
        console.log("SUMMARY");
        console.log("============================================");
        console.log(`Total markdown files checked: ${markdownFiles.length}`);
        console.log(`Total broken links found: ${brokenLinks.length}`);
        console.log(`Total validation issues found: ${allIssues.length}`);

        if (allIssues.length > 0) {
            console.log("\nValidation Issues by Type:");
            const issuesByType = {};
            allIssues.forEach(issue => {
                issuesByType[issue.type] = (issuesByType[issue.type] || 0) + 1;
            });
            Object.keys(issuesByType).forEach(type => {
                console.log(`  - ${type}: ${issuesByType[type]}`);
            });
        }

        if (brokenLinks.length > 0) {
            console.log("\n📎 Broken Links:");
            brokenLinks.forEach((link, index) => {
                console.log(`\n${index + 1}. ${link.file}:${link.lineNumber}`);
                console.log(`   Link: ${link.originalLink}`);
                console.log(`   Resolved: ${link.resolvedPath}`);
                console.log(`   Status: ${link.statusCode}`);
            });
        } else {
            console.log("\n✅ All links are valid!");
        }

        if (allIssues.length > 0) {
            console.log("\n⚠️ Validation Issues:");
            const errorCount = allIssues.filter(i => i.severity === 'error').length;
            const warningCount = allIssues.filter(i => i.severity === 'warning').length;
            console.log(`   Errors: ${errorCount}`);
            console.log(`   Warnings: ${warningCount}`);

            if (shouldComment) {
                console.log(`\n✅ Comments added to PR #${prNumber}`);
            }
        } else {
            console.log("\n✅ No validation issues found!");
        }

        // Store results in environment variables
        pm.environment.set("broken_links_report", JSON.stringify(brokenLinks, null, 2));
        pm.environment.set("validation_issues_report", JSON.stringify(allIssues, null, 2));

    } catch (error) {
        console.error("❌ Script Error:", error);
        console.error("Error details:", error.message);
    }
})();
