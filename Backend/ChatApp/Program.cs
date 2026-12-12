using ChatApp.Common;
using ChatApp.Common.ErrorHandling;
using ChatApp.Data;
using ChatApp.Hubs;
using ChatApp.Startup;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.SignalR;

var builder = WebApplication.CreateBuilder(args);

// Console only (no Windows EventLog). JSON lines outside Development for log aggregation.
builder.Logging.ClearProviders();
if (builder.Environment.IsDevelopment())
    builder.Logging.AddSimpleConsole(options => options.SingleLine = true);
else
    builder.Logging.AddJsonConsole();

builder.WebHost.ConfigureKestrel(options =>
{
    options.AddServerHeader = false;
    options.Limits.MaxRequestBodySize = ValidationLimits.MaxRequestBodyBytes;
});

// Keep uploads (≤ MaxRequestBodyBytes) in memory instead of buffering them to a temp file.
builder.Services.Configure<Microsoft.AspNetCore.Http.Features.FormOptions>(options =>
{
    options.MultipartBodyLengthLimit = ValidationLimits.MaxRequestBodyBytes;
    options.MemoryBufferThreshold = ValidationLimits.MaxRequestBodyBytes;
});

builder.Services
    .AddPersistence()
    .AddJwtAuthentication(builder.Configuration)
    .AddApiRateLimiting(builder.Configuration)
    .AddFrontendCors(builder.Configuration)
    .AddApplicationServices(builder.Configuration, builder.Environment);

builder.Services.AddControllers();
builder.Services.AddSignalR(options => options.AddFilter<HubExceptionFilter>());
builder.Services.AddProblemDetails();
builder.Services.AddExceptionHandler<GlobalExceptionHandler>();
builder.Services.AddHealthChecks().AddDbContextCheck<AppDbContext>("database", tags: ["ready"]);
builder.Services.AddOpenApi();

var app = builder.Build();

app.UseExceptionHandler();
app.UseStatusCodePages();

if (app.Environment.IsDevelopment())
    app.MapOpenApi();
else
    app.UseHsts();

app.UseCors(ApplicationExtensions.FrontendCorsPolicy);
app.UseAuthentication();
app.UseRateLimiter();
app.UseAuthorization();

app.MapControllers();
app.MapHub<ChatHub>(ChatHub.Route);
app.MapHealthChecks("/health/live", new HealthCheckOptions { Predicate = _ => false });
app.MapHealthChecks("/health/ready", new HealthCheckOptions { Predicate = check => check.Tags.Contains("ready") });

app.Run();

/// <summary>Entry point; public so integration tests can use WebApplicationFactory&lt;Program&gt;.</summary>
public partial class Program;
