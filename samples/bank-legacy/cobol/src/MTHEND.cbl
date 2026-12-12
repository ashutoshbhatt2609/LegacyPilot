       IDENTIFICATION DIVISION.
       PROGRAM-ID. MTHEND.
       AUTHOR. RETAIL-BANKING-SYSTEMS.
      *----------------------------------------------------------------*
      * MTHEND - MONTH-END BATCH                                       *
      *   READS THE ACCOUNT EXTRACT, ASSESSES FEES (FEECALC), ACCRUES  *
      *   INTEREST (INTCALC) AND PRINTS NEW BALANCES AND TOTALS.       *
      *----------------------------------------------------------------*
       ENVIRONMENT DIVISION.
       INPUT-OUTPUT SECTION.
       FILE-CONTROL.
           SELECT ACCT-IN ASSIGN TO 'ACCTIN.DAT'
               ORGANIZATION IS LINE SEQUENTIAL
               FILE STATUS IS WS-IN-STATUS.
       DATA DIVISION.
       FILE SECTION.
       FD  ACCT-IN.
       01  ACCT-IN-REC.
           05  IN-ACCT-ID              PIC X(10).
           05  IN-ACCT-TYPE            PIC X.
           05  IN-ACCT-STATUS          PIC X.
           05  IN-BALANCE              PIC S9(9)V99
                                       SIGN IS LEADING SEPARATE.
           05  IN-BASE-RATE            PIC 9V9999.
           05  IN-MIN-BALANCE          PIC 9(7)V99.
           05  IN-OD-COUNT             PIC 9(3).
       WORKING-STORAGE SECTION.
       01  WS-IN-STATUS                PIC XX.
       01  WS-EOF-FLAG                 PIC X          VALUE 'N'.
           88  WS-EOF                                 VALUE 'Y'.
       01  WS-COUNTERS.
           05  WS-READ-CNT             PIC 9(5)       VALUE ZERO.
           05  WS-FEE-CNT              PIC 9(5)       VALUE ZERO.
       01  WS-TOTALS.
           05  WS-TOT-FEES             PIC S9(9)V99   VALUE ZERO.
           05  WS-TOT-INTEREST         PIC S9(9)V99   VALUE ZERO.
       01  WS-NEW-BALANCE              PIC S9(9)V99.
       01  WS-DISP-AMT                 PIC -(9)9.99.
       COPY ACCTREC.
       COPY FEEREC.
       COPY INTREC.
       PROCEDURE DIVISION.
       0000-MAINLINE.
           PERFORM 1000-INIT
           PERFORM 2000-PROCESS UNTIL WS-EOF
           PERFORM 9000-TERMINATE
           STOP RUN.
      *
       1000-INIT.
           OPEN INPUT ACCT-IN
           IF WS-IN-STATUS NOT = '00'
               DISPLAY 'MTHEND: CANNOT OPEN ACCTIN, STATUS '
                       WS-IN-STATUS
               MOVE 16 TO RETURN-CODE
               STOP RUN
           END-IF
           DISPLAY 'ACCOUNT    T NEW BALANCE    FEE REASON'
           PERFORM 8000-READ-ACCT.
      *
       2000-PROCESS.
           ADD 1 TO WS-READ-CNT
           PERFORM 2100-BUILD-ACCOUNT
           CALL 'FEECALC' USING ACCOUNT-RECORD FEE-RESULT
           CALL 'INTCALC' USING ACCOUNT-RECORD INTEREST-RESULT
           COMPUTE WS-NEW-BALANCE = ACCT-BALANCE - FEE-TOTAL-AMT
                                  + INT-AMOUNT
           IF FEE-TOTAL-AMT > ZERO
               ADD 1 TO WS-FEE-CNT
           END-IF
           ADD FEE-TOTAL-AMT TO WS-TOT-FEES
           ADD INT-AMOUNT TO WS-TOT-INTEREST
           MOVE WS-NEW-BALANCE TO WS-DISP-AMT
           DISPLAY ACCT-ID ' ' ACCT-TYPE ' ' WS-DISP-AMT ' '
                   FEE-REASON
           PERFORM 8000-READ-ACCT.
      *
       2100-BUILD-ACCOUNT.
           INITIALIZE ACCOUNT-RECORD
           MOVE IN-ACCT-ID             TO ACCT-ID
           MOVE IN-ACCT-TYPE           TO ACCT-TYPE
           MOVE IN-ACCT-STATUS         TO ACCT-STATUS
           MOVE IN-BALANCE             TO ACCT-BALANCE
           MOVE IN-BASE-RATE           TO ACCT-BASE-RATE
           MOVE IN-MIN-BALANCE         TO ACCT-MIN-BALANCE
           MOVE IN-OD-COUNT            TO ACCT-OVERDRAFT-COUNT.
      *
       8000-READ-ACCT.
           READ ACCT-IN
               AT END SET WS-EOF TO TRUE
           END-READ.
      *
       9000-TERMINATE.
           CLOSE ACCT-IN
           DISPLAY '----------------------------------------'
           DISPLAY 'ACCOUNTS READ    : ' WS-READ-CNT
           DISPLAY 'ACCOUNTS WITH FEE: ' WS-FEE-CNT
           MOVE WS-TOT-FEES TO WS-DISP-AMT
           DISPLAY 'TOTAL FEES       : ' WS-DISP-AMT
           MOVE WS-TOT-INTEREST TO WS-DISP-AMT
           DISPLAY 'TOTAL INTEREST   : ' WS-DISP-AMT.
