import { useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";

type Likelihood = "high" | "medium" | "low";
type Diagnosis = {
  summary: string;
  causes: { title: string; likelihood: Likelihood; explanation: string; evidence: string }[];
  steps: { title: string; detail: string }[];
  missing_info: string[];
};

const likelihoodLabel: Record<Likelihood, string> = { high: "סבירות גבוהה", medium: "סבירות בינונית", low: "סבירות נמוכה" };
const likelihoodVariant: Record<Likelihood, "destructive" | "default" | "secondary"> = {
  high: "destructive",
  medium: "default",
  low: "secondary",
};

const MIN_LENGTH = 10;
const MAX_LENGTH = 2000;

export const MeckanoDiagnosisPanel = () => {
  const [description, setDescription] = useState("");
  const [employeeQuery, setEmployeeQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<Diagnosis | null>(null);
  const [error, setError] = useState<string | null>(null);

  const tooShort = description.trim().length < MIN_LENGTH;

  const analyze = async () => {
    setBusy(true);
    setProgress(0);
    setResult(null);
    setError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) throw new Error("Session expired — please sign in again.");
      const res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/meckano-diagnose`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
        },
        body: JSON.stringify({
          description: description.trim(),
          employee_query: employeeQuery.trim() || undefined,
        }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;
      const handle = (line: string) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.type === "progress") setProgress(msg.chars);
        else if (msg.type === "result") {
          setResult(msg.data as Diagnosis);
          finished = true;
        } else if (msg.type === "error") throw new Error(msg.message);
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(handle);
      }
      handle(buffer);
      if (!finished) throw new Error("The analysis ended without an answer. Try again.");
    } catch (e: any) {
      const message = e?.message || String(e);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="border-0 shadow-sm">
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-primary" />
          Meckano sync diagnosis
        </CardTitle>
        <p className="text-xs text-muted-foreground">
          Describe a sync problem. The last 30 days of sync history and employee links are analysed to suggest likely
          causes and fixes. Nothing is changed.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="diagnosis-description">Describe the problem</Label>
          <Textarea
            id="diagnosis-description"
            dir="auto"
            rows={4}
            maxLength={MAX_LENGTH}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="לדוגמה: לעובד יש במקאנו 260 שעות החודש, ובמערכת מופיעות רק 190"
          />
          <p className="text-xs text-muted-foreground">
            {description.length}/{MAX_LENGTH}
          </p>
        </div>
        <div className="space-y-1.5 max-w-sm">
          <Label htmlFor="diagnosis-employee">Employee name (optional)</Label>
          <Input
            id="diagnosis-employee"
            dir="auto"
            maxLength={100}
            value={employeeQuery}
            onChange={(e) => setEmployeeQuery(e.target.value)}
            placeholder="e.g. Nikhil"
          />
          <p className="text-xs text-muted-foreground">Adds this employee's links and recent days to the analysis.</p>
        </div>
        <Button size="sm" disabled={busy || tooShort} onClick={analyze}>
          {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Sparkles className="h-4 w-4 mr-1" />}
          Analyze
        </Button>

        {busy && (
          <p className="text-sm text-muted-foreground" role="status">
            {progress > 0 ? `Writing the analysis… (${progress} characters)` : "Reading sync history…"}
          </p>
        )}

        {error && !busy && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}

        {result && (
          <div dir="rtl" className="space-y-5 rounded-md border bg-muted/30 p-4 text-right" data-testid="diagnosis-result">
            <p className="text-sm leading-relaxed">{result.summary}</p>

            <section className="space-y-3">
              <h3 className="text-sm font-semibold">סיבות אפשריות</h3>
              {result.causes.length === 0 && <p className="text-sm text-muted-foreground">לא נמצאה סיבה בנתונים.</p>}
              {result.causes.map((c, i) => (
                <div key={i} className="rounded-md border bg-background p-3 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{c.title}</span>
                    <Badge variant={likelihoodVariant[c.likelihood] ?? "secondary"}>
                      {likelihoodLabel[c.likelihood] ?? c.likelihood}
                    </Badge>
                  </div>
                  <p className="text-sm leading-relaxed">{c.explanation}</p>
                  {c.evidence && <p className="text-xs text-muted-foreground">ראיות: {c.evidence}</p>}
                </div>
              ))}
            </section>

            <section className="space-y-2">
              <h3 className="text-sm font-semibold">צעדי תיקון מוצעים</h3>
              <ol className="list-decimal space-y-2 pr-5 text-sm">
                {result.steps.map((s, i) => (
                  <li key={i}>
                    <span className="font-medium">{s.title}</span>
                    <p className="leading-relaxed text-muted-foreground">{s.detail}</p>
                  </li>
                ))}
              </ol>
            </section>

            {result.missing_info.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-sm font-semibold">מידע חסר</h3>
                <ul className="list-disc space-y-1 pr-5 text-sm text-muted-foreground">
                  {result.missing_info.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              </section>
            )}

            <p className="text-xs text-muted-foreground">
              הניתוח נוצר על ידי AI ועלול לטעות. בדקו את הממצאים לפני שינוי שעות, גבייה או שכר.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
};
