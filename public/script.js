const apiBase = "";

async function formatTranscript() {
  try {
    const file = document.getElementById("srtFile").files[0];
    const interviewer = document.getElementById("interviewer").value.trim();
    const interviewee = document.getElementById("interviewee").value.trim();

    if (!file) return alert("Upload an .srt file");
    if (!interviewer || !interviewee) return alert("Enter both full names");

  const form = new FormData();
  form.append("srt", file);
  form.append("interviewer", interviewer);
  form.append("interviewee", interviewee);

  const res = await fetch(`${apiBase}/format`, { method: "POST", body: form });

  if (!res.ok) {
    const errText = await res.text();
    document.getElementById("transcriptOut").textContent = `Error: ${errText}`;
    return;
  }

  const text = await res.text();

  // Show first 5 speaker changes in preview
  const allLines = text.split("\n");
  const previewLines = allLines.slice(0, 5).join("\n");
  document.getElementById("transcriptOut").textContent = previewLines + (allLines.length > 5 ? "\n..." : "");

  // Generate PDF
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 25.4; // 1 inch = 25.4mm
  const maxWidth = pageWidth - margin * 2;
  const lineHeight = 6;
  let y = margin;

  const lines = text.split("\n");

  for (const line of lines) {
    // Check if line has a speaker label (Name: text)
    const colonIndex = line.indexOf(":");

    if (colonIndex > 0 && colonIndex < 50) {
      const speakerName = line.slice(0, colonIndex + 1);
      const content = line.slice(colonIndex + 1);

      // Bold for speaker name
      doc.setFont("times", "bold");
      doc.setFontSize(12);
      const nameWidth = doc.getTextWidth(speakerName);

      // Check if we need a new page
      if (y > pageHeight - margin) {
        doc.addPage();
        y = margin;
      }

      doc.text(speakerName + " ", margin, y);

      // Normal for content
      doc.setFont("times", "normal");
      doc.setFontSize(12);

      // Account for space after name
      const nameWithSpaceWidth = nameWidth + doc.getTextWidth(" ");

      // Split content - first line has less space (after the name)
      const firstLineWidth = maxWidth - nameWithSpaceWidth;
      const contentTrimmed = content.trim();

      // Get what fits on the first line
      const firstLineText = doc.splitTextToSize(contentTrimmed, firstLineWidth);

      if (firstLineText.length > 0 && firstLineText[0]) {
        // First part on same line as name
        doc.text(firstLineText[0], margin + nameWithSpaceWidth, y);
        y += lineHeight;

        // Get remaining text after first line
        const firstLineLength = firstLineText[0].length;
        const remainingText = contentTrimmed.slice(firstLineLength).trim();

        if (remainingText) {
          // Split remaining text to full width
          const remainingLines = doc.splitTextToSize(remainingText, maxWidth);

          for (const line of remainingLines) {
            if (y > pageHeight - margin) {
              doc.addPage();
              y = margin;
            }
            doc.text(line, margin, y);
            y += lineHeight;
          }
        }
      } else {
        y += lineHeight;
      }
    } else {
      // No speaker label, just regular text
      doc.setFont("times", "normal");
      doc.setFontSize(12);
      const splitLines = doc.splitTextToSize(line, maxWidth);

      for (const splitLine of splitLines) {
        if (y > pageHeight - margin) {
          doc.addPage();
          y = margin;
        }
        doc.text(splitLine, margin, y);
        y += lineHeight;
      }
    }
  }

    const pdfName = `${interviewee} Interview.pdf`;
    doc.save(pdfName);
  } catch (err) {
    alert("Error: " + err.message);
    console.error(err);
  }
}

async function analyzeSegment() {
  const text = document.getElementById("segment").value.trim();

  if (!text) return alert("Paste a segment first");

  document.getElementById("keywordsOut").textContent = "Analyzing...";

  const res = await fetch(`${apiBase}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text })
  });

  const data = await res.json();

  if (!res.ok) {
    document.getElementById("keywordsOut").textContent = `Error: ${data.error || res.statusText}`;
    return;
  }

  document.getElementById("keywordsOut").textContent =
    (data.keywords || []).map(k => `- ${k}`).join("\n");
}

async function findLocations() {
  const file = document.getElementById("locationFile").files[0];
  const pastedText = document.getElementById("locationText").value.trim();
  const interviewer = document.getElementById("locationInterviewer").value.trim();
  const interviewee = document.getElementById("locationInterviewee").value.trim();

  if (!file && !pastedText) {
    return alert("Upload a file or paste text");
  }

  document.getElementById("locationsOut").textContent = "Searching...";

  let text = pastedText;

  // If file is provided, read it
  if (file) {
    text = await file.text();
  }

  const res = await fetch(`${apiBase}/locations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, excludeNames: [interviewer, interviewee].filter(Boolean) })
  });

  const data = await res.json();

  if (!res.ok) {
    document.getElementById("locationsOut").textContent = `Error: ${data.error || res.statusText}`;
    return;
  }

  // Format output by category
  let output = "";
  if (data.universities && data.universities.length > 0) {
    output += "Universities/Colleges:\n" + data.universities.map(u => `  - ${u}`).join("\n") + "\n\n";
  }
  if (data.cities && data.cities.length > 0) {
    output += "Cities:\n" + data.cities.map(c => `  - ${c}`).join("\n") + "\n\n";
  }
  if (data.states && data.states.length > 0) {
    output += "States/Provinces:\n" + data.states.map(s => `  - ${s}`).join("\n") + "\n\n";
  }
  if (data.countries && data.countries.length > 0) {
    output += "Countries:\n" + data.countries.map(c => `  - ${c}`).join("\n") + "\n\n";
  }
  if (data.other && data.other.length > 0) {
    output += "Other Locations:\n" + data.other.map(o => `  - ${o}`).join("\n");
  }

  if (!output.trim()) {
    output = "No locations found.";
  }

  document.getElementById("locationsOut").textContent = output.trim();
}

async function findFaculty() {
  const file = document.getElementById("facultyFile").files[0];

  if (!file) {
    return alert("Upload an .srt file");
  }

  document.getElementById("facultyOut").textContent = "Searching...";

  const form = new FormData();
  form.append("file", file);

  try {
    const res = await fetch(`${apiBase}/faculty`, {
      method: "POST",
      body: form
    });

    const data = await res.json();

    if (!res.ok) {
      document.getElementById("facultyOut").textContent = `Error: ${data.error || res.statusText}`;
      return;
    }

    if (!data.faculty || data.faculty.length === 0) {
      document.getElementById("facultyOut").textContent = "No retired faculty found in this transcript.";
      return;
    }

    // Format output: Name - timestamps
    const output = data.faculty.map(f => {
      const timestamps = f.timestamps.length > 0 ? f.timestamps.join(", ") : "mentioned";
      return `${f.name} — ${timestamps}`;
    }).join("\n");

    document.getElementById("facultyOut").textContent = output;
  } catch (err) {
    document.getElementById("facultyOut").textContent = `Error: ${err.message}`;
  }
}

async function findSubjects() {
  const text = document.getElementById("subjectText").value.trim();

  if (!text) return alert("Paste transcript text first");

  document.getElementById("subjectsOut").textContent = "Matching subject terms...";

  try {
    const res = await fetch(`${apiBase}/subjects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text })
    });

    const data = await res.json();

    if (!res.ok) {
      document.getElementById("subjectsOut").textContent = `Error: ${data.error || res.statusText}`;
      return;
    }

    if (!data.subjects || data.subjects.length === 0) {
      document.getElementById("subjectsOut").textContent = "No matching subject terms found.";
      return;
    }

    document.getElementById("subjectsOut").textContent =
      data.subjects.map(s => `- ${s}`).join("\n");
  } catch (err) {
    document.getElementById("subjectsOut").textContent = `Error: ${err.message}`;
  }
}

document.getElementById("btnFormat").addEventListener("click", formatTranscript);
document.getElementById("btnAnalyze").addEventListener("click", analyzeSegment);
document.getElementById("btnFindLocations").addEventListener("click", findLocations);
document.getElementById("btnFindFaculty").addEventListener("click", findFaculty);
document.getElementById("btnFindSubjects").addEventListener("click", findSubjects);
